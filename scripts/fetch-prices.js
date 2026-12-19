#!/usr/bin/env node
/**
 * fetch-prices.js — vrais prix via PriceCharting (côté serveur, runner GitHub).
 * Pour chaque carte : résolution « nom-de-set-EN + numéro » → page produit →
 * RAW (Ungraded) + PSA 9 (Grade 9) + PSA 10 + historique réel. USD converti en €.
 * Écrit prices.json { [id]: { raw, psa9, psa10, currency:"EUR", history:[{t,raw}], source, url } }.
 *
 * Les cartes FR/JP se résolvent automatiquement vers leur équivalent EN via set+numéro
 * (ex. Méga-Amphinobi ex 22 → Mega Greninja ex, Chaos Rising).
 *
 * Modes : `--validate` (log un échantillon sans écrire) · `--sample N`.
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const HTML = path.join(ROOT, "poke-tracker.html");
const OUT = path.join(ROOT, "prices.json");
const USD_EUR = 0.92;
const PTCG_KEY = process.env.POKEMONTCG_IO_API_KEY || "";

// ── Extraction de littéraux depuis le HTML ───────────────────────────────────
function extractLiteral(src, name) {
  const anchor = src.indexOf(`const ${name} =`);
  if (anchor === -1) return null;
  let i = src.indexOf("=", anchor) + 1;
  while (/\s/.test(src[i])) i++;
  const open = src[i], close = open === "[" ? "]" : "}";
  if (open !== "[" && open !== "{") return null;
  let depth = 0, str = null, esc = false;
  for (let j = i; j < src.length; j++) {
    const ch = src[j], nx = src[j + 1];
    if (str) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === str) str = null; continue; }
    if (ch === "/" && nx === "/") { const e = src.indexOf("\n", j); j = e === -1 ? src.length : e; continue; }
    if (ch === "/" && nx === "*") { const e = src.indexOf("*/", j); j = e === -1 ? src.length : e + 1; continue; }
    if (ch === '"' || ch === "'" || ch === "`") { str = ch; continue; }
    if (ch === open) depth++;
    else if (ch === close) { depth--; if (depth === 0) return src.slice(i, j + 1); }
  }
  return null;
}
function evalLiteral(src, name) {
  const lit = extractLiteral(src, name);
  if (!lit) return name.endsWith("META") ? {} : [];
  try { return Function(`"use strict"; return (${lit});`)(); }
  catch { return name.endsWith("META") ? {} : []; }
}

// ── Table set interne → nom PriceCharting (EN) ───────────────────────────────
// Clé = code tcgdex (avant le "-"). Étendable ; carte non mappée = ignorée (repli app).
const PC_SET = {
  me01: "Mega Evolution", me02: "Phantasmal Flames", "me02.5": "Ascended Heroes",
  me03: "Perfect Order", me04: "Chaos Rising", mep: "Mega Evolution Black Star Promos",
  sv01: "Scarlet Violet", sv02: "Paldea Evolved", sv03: "Obsidian Flames",
  sv05: "Temporal Forces", sv10: "Destined Rivals", plt: "Platinum",
  swsh1: "Sword Shield", swsh4: "Vivid Voltage", sv3pt5: "151",
  base1: "Base Set", base2: "Jungle", base3: "Fossil", base5: "Team Rocket", neo1: "Neo Genesis",
  SV11B: "Japanese Black Bolt", SV4K: "Japanese Ancient Roar", SV2P: "Japanese Clay Burst",
  SV2a: "Japanese 151", S4a: "Japanese Shiny Star V",
};
// Repli par texte du champ `set` (cartes owned/watch sans tcgdex).
const PC_SET_TEXT = {
  "neo genesis": "Neo Genesis", "fossil": "Fossil", "jungle": "Jungle", "team up": "Team Up",
  "phantasmal flames": "Phantasmal Flames", "151": "151", "151 sv2a": "Japanese 151",
  "champion's path": "Champions Path", "prismatic evolutions": "Prismatic Evolutions",
  "paldea evolved": "Paldea Evolved", "base expansion pack": "Base Set", "team rocket": "Team Rocket",
  "xy flashfire": "XY Flashfire", "southern islands": "Southern Islands", "vivid voltage": "Vivid Voltage",
  "base set unlimited": "Base Set", "base set": "Base Set", "chilling reign": "Chilling Reign",
};

const digits = s => (String(s).match(/\d+/) || [""])[0].replace(/^0+/, "") || "0";

// Construit "setName number" pour une carte (ou null si set inconnu).
function cardQuery(card, meta) {
  let setCode = null, num = null;
  const td = card.tcgdex || (meta && meta[card.id] && meta[card.id].tcgdex);
  if (td && td.includes("-")) { const [s, n] = td.split("-"); setCode = s; num = digits(n); }
  if (!num) { const m = (card.number || card.fullName || card.name || "").match(/(\d+)\s*\/\s*\d+/); if (m) num = digits(m[1]); }
  if (!num) { const m = (card.name || "").match(/\b(\d{1,3})\b/); if (m) num = digits(m[1]); }
  if (!num) return null;
  let setName = setCode && PC_SET[setCode];
  if (!setName) setName = PC_SET_TEXT[(card.set || "").toLowerCase().replace(/^[a-z0-9]+ · /i, "").trim()];
  if (!setName && card.set) setName = PC_SET_TEXT[card.set.toLowerCase()];
  if (!setName) return null;
  return `${setName} ${num}`;
}

// ── Réseau ───────────────────────────────────────────────────────────────────
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function fetchText(url, tries = 1) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(20000),
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36", "Accept-Language": "en,fr" } });
      if (r.status === 200) return { url: r.url, body: await r.text() };
      last = new Error("HTTP " + r.status);
    } catch (e) { last = e; }
    await sleep(1200 * (i + 1));
  }
  throw last;
}
const isProduct = h => /id=["']used_price["']/.test(h);
const firstLink = h => { const m = h.match(/href="(?:https?:\/\/www\.pricecharting\.com)?(\/game\/[^"?#]+)"/); return m ? "https://www.pricecharting.com" + m[1] : null; };

async function resolve(query) {
  const s = await fetchText(`https://www.pricecharting.com/search-products?q=${encodeURIComponent(query)}&type=prices`);
  if (isProduct(s.body)) return s;
  const link = firstLink(s.body);
  if (!link) return null;
  return await fetchText(link);
}

const priceUSD = (h, id) => { const m = h.match(new RegExp(`id=["']${id}["'][\\s\\S]{0,260}?\\$([0-9][0-9,]*\\.?[0-9]*)`)); return m ? parseFloat(m[1].replace(/,/g, "")) : null; };
const eur = usd => (usd == null ? null : Math.round(usd * USD_EUR * 100) / 100);
const round2 = n => (n == null ? null : Math.round(n * 100) / 100);

// ── pokemontcg.io : prix CardMarket (€ natif) + TCGplayer (USD→€) ────────────
// Interroge l'API par `set.id:xxx number:n` (champ ptcgioQ). Renvoie {cm, tcg, cmUrl}
// ou null. CardMarket est déjà en euros (pas de conversion). Couverture en retard
// sur les sets tout récents → simplement absent (repli PriceCharting).
async function fetchPTCG(q) {
  const url = `https://api.pokemontcg.io/v2/cards?q=${encodeURIComponent(q)}&pageSize=1&orderBy=-set.releaseDate`;
  const headers = { Accept: "application/json" };
  if (PTCG_KEY) headers["X-Api-Key"] = PTCG_KEY;
  const r = await fetch(url, { signal: AbortSignal.timeout(20000), headers });
  if (r.status !== 200) throw new Error("PTCG HTTP " + r.status);
  const j = await r.json();
  const card = j.data && j.data[0];
  if (!card) return null;
  // CardMarket € (tendance > moyenne de vente > avg7)
  let cm = null, cmUrl = null;
  if (card.cardmarket && card.cardmarket.prices) {
    const p = card.cardmarket.prices;
    cm = p.trendPrice ?? p.averageSellPrice ?? p.avg7 ?? p.avg30 ?? null;
    cmUrl = card.cardmarket.url || null;
  }
  // TCGplayer USD (market > mid > low), meilleure variante dispo → €
  let tcgUsd = null;
  if (card.tcgplayer && card.tcgplayer.prices) {
    const v = card.tcgplayer.prices;
    const order = ["holofoil", "normal", "reverseHolofoil", "1stEditionHolofoil", "unlimitedHolofoil", "1stEditionNormal"];
    let pick = order.map(k => v[k]).find(Boolean) || Object.values(v)[0] || null;
    if (pick) tcgUsd = pick.market ?? pick.mid ?? pick.low ?? null;
  }
  return { cm: round2(cm), tcg: eur(tcgUsd), cmUrl };
}

// ── TCGdex : CardMarket € (trend) + TCGplayer (USD→€) par id tcgdex ───────────
// Même source que le skill `card-price` : api.tcgdex.net renvoie pricing.cardmarket
// (euros natifs) et pricing.tcgplayer[variant].marketPrice (USD). Couvre les sets
// que pokemontcg.io ne connaît pas encore (ex. 30th) tant que tcgdex les référence.
async function fetchTCGdex(tcgId) {
  const r = await fetch(`https://api.tcgdex.net/v2/en/cards/${encodeURIComponent(tcgId)}`,
    { signal: AbortSignal.timeout(20000), headers: { Accept: "application/json", "User-Agent": "poke-tracker/1.0 (+github.com/thomgros/pokemon-tracker)" } });
  if (r.status !== 200) throw new Error("TCGdex HTTP " + r.status);
  const j = await r.json();
  const pr = j.pricing || {};
  // CardMarket € (trend > avg > avg7 > avg30)
  let cm = null;
  if (pr.cardmarket) { const c = pr.cardmarket; cm = c.trend ?? c.avg ?? c.avg7 ?? c.avg30 ?? null; }
  // TCGplayer USD → meilleure variante avec marketPrice → €
  let tcgUsd = null;
  if (pr.tcgplayer) {
    const v = pr.tcgplayer;
    const order = ["holofoil", "normal", "reverse-holofoil", "1st-edition-holofoil", "1st-edition-normal"];
    const pick = order.map(k => v[k]).find(x => x && x.marketPrice != null)
      || Object.values(v).find(x => x && x.marketPrice != null) || null;
    if (pick) tcgUsd = pick.marketPrice;
  }
  return { cm: round2(cm), tcg: eur(tcgUsd) };
}

async function main() {
  const src = fs.readFileSync(HTML, "utf8");
  // Historique RAW réel accumulé d'un run à l'autre (1 pt/jour). On purge les points
  // aberrants d'anciennes versions (hors bande 0.25×–4× du RAW du jour).
  let prevCards = {};
  try { prevCards = JSON.parse(fs.readFileSync(OUT, "utf8")).cards || {}; } catch {}
  const today = new Date().toISOString().slice(0, 10);
  const CLASSEUR = evalLiteral(src, "CLASSEUR_CARDS");
  const OWNED = evalLiteral(src, "DEFAULT_OWNED");
  const META = evalLiteral(src, "GRADING_META");
  const WATCH = evalLiteral(src, "DEFAULT_WATCH");
  const all = [
    ...CLASSEUR.map(c => ({ ...c, _id: c.id })),
    ...OWNED.map(c => ({ ...c, _id: c.id })),
    ...WATCH.map(c => ({ ...c, _id: String(c.id) })),
  ];

  const validate = process.argv.includes("--validate");
  const sIdx = process.argv.indexOf("--sample");
  const sample = sIdx !== -1 ? parseInt(process.argv[sIdx + 1], 10) : 0;
  const jobs = all.map(c => ({
    id: c._id, name: c.fullName || c.name,
    q: cardQuery(c, META),
    ptcg: c.ptcgioQ || (META[c.id] && META[c.id].ptcgioQ) || null,
    td: c.tcgdex || (META[c.id] && META[c.id].tcgdex) || null,
  })).filter(j => j.q || j.ptcg || j.td);
  const list = sample ? jobs.slice(0, sample) : jobs;
  console.log(`${jobs.length} cartes résolvables / ${all.length}${validate ? " · MODE VALIDATION" : ""}${PTCG_KEY ? " · clé PTCG ✓" : " · PTCG sans clé"}`);

  const out = {};
  let ok = 0, miss = 0, err = 0, cmN = 0, tcgN = 0;
  // Coupe-circuit PriceCharting : s'il échoue en rafale (site down/bloqué), on
  // arrête de l'interroger pour ne pas faire traîner le run des dizaines de minutes.
  let pcFails = 0, pcDown = false;
  for (const j of list) {
    try {
      let entry = null;

      // ── PriceCharting : RAW + PSA 9/10 (isolé : un échec ne doit pas priver
      //    la carte des sources pokemontcg.io / TCGdex qui suivent) ──
      if (j.q && !pcDown) {
        try {
          const r = await resolve(j.q);
          pcFails = 0;
          if (r) {
            const raw = priceUSD(r.body, "used_price"), g9 = priceUSD(r.body, "complete_price"), p10 = priceUSD(r.body, "new_price");
            // Garde-fou cohérence : le RAW ne doit pas dépasser le PSA 9, ni le PSA 9 le PSA 10.
            // Sinon = mauvaise page/variante scrapée (ex. Riolu Platine à 2668€) → on ignore PriceCharting.
            const incoherent = (g9 != null && raw != null && raw > g9 * 1.15) || (g9 != null && p10 != null && g9 > p10 * 1.15);
            if (raw != null && !incoherent) entry = { raw: eur(raw), psa9: eur(g9), psa10: eur(p10), currency: "EUR", source: "pricecharting", url: r.url.split("?")[0], ts: Date.now() };
            else if (incoherent && validate) console.log(`  ⚠ ${j.id} "${j.q}" — prix incohérents ignorés (raw ${raw} / psa9 ${g9} / psa10 ${p10})`);
          }
        } catch (e) {
          if (++pcFails >= 8 && !pcDown) { pcDown = true; console.log("⚠ PriceCharting injoignable (8 échecs d'affilée) — désactivé pour ce run"); }
          if (validate) console.log(`  ~ ${j.id} PriceCharting — ${e.message}`);
        }
      }

      // ── pokemontcg.io : CardMarket € + TCGplayer € ──
      if (j.ptcg) {
        try {
          const p = await fetchPTCG(j.ptcg);
          if (p && (p.cm != null || p.tcg != null)) {
            if (!entry) entry = { currency: "EUR", ts: Date.now() };
            if (p.cm != null) { entry.cm = p.cm; cmN++; }
            if (p.tcg != null) { entry.tcg = p.tcg; tcgN++; }
            if (p.cmUrl) entry.cmUrl = p.cmUrl;
          }
        } catch (e) { if (validate) console.log(`  ~ ${j.id} PTCG — ${e.message}`); }
        // Sans clé API, pokemontcg.io limite à ~30 req/min → on espace à ~2 s.
        await sleep(PTCG_KEY ? 300 : 2100);
      }

      // ── TCGdex : complète CardMarket € / TCGplayer € par id tcgdex ──
      // (comble les cartes sans source PriceCharting/pokemontcg.io, ex. set 30th)
      if (j.td && (!entry || entry.cm == null || entry.tcg == null)) {
        try {
          const p = await fetchTCGdex(j.td);
          if (p && (p.cm != null || p.tcg != null)) {
            if (!entry) entry = { currency: "EUR", ts: Date.now() };
            if (entry.cm == null && p.cm != null) { entry.cm = p.cm; entry.cmSource = "tcgdex"; cmN++; }
            if (entry.tcg == null && p.tcg != null) { entry.tcg = p.tcg; tcgN++; }
          }
        } catch (e) { if (validate) console.log(`  ~ ${j.id} TCGdex — ${e.message}`); }
        await sleep(350);
      }

      if (!entry) { miss++; if (validate) console.log(`  ✗ ${j.id} "${j.q || j.ptcg}" — aucune source`); await sleep(250); continue; }

      // Garde-fou : cm/tcg aberrants (glitch pokemontcg.io / mauvaise variante) —
      // ignorés s'ils s'écartent trop du RAW PriceCharting de référence.
      if (entry.source === "pricecharting" && entry.raw != null) {
        if (entry.cm  != null && (entry.cm  > entry.raw * 4 || entry.cm  < entry.raw * 0.1)) delete entry.cm;
        if (entry.tcg != null && (entry.tcg > entry.raw * 6 || entry.tcg < entry.raw * 0.1)) delete entry.tcg;
      }

      // RAW de repli = CardMarket (€) si PriceCharting absent (sets récents)
      if (entry.raw == null && entry.cm != null) { entry.raw = entry.cm; entry.source = "cardmarket"; }
      if (entry.raw == null) { miss++; if (validate) console.log(`  ✗ ${j.id} — pas de RAW`); await sleep(250); continue; }

      // Historique RAW réel accumulé (purge des points aberrants hors 0.25×–4×)
      const rawE = entry.raw, prev = prevCards[j.id];
      const carried = (prev && Array.isArray(prev.history) ? prev.history : [])
        .filter(p => p.t !== today && p.raw > 0 && p.raw <= rawE * 4 && p.raw >= rawE * 0.25);
      entry.history = [...carried, { t: today, raw: rawE }].slice(-90);

      out[j.id] = entry; ok++;
      if (validate) console.log(`  ✓ ${j.id} → raw ${entry.raw}€ | CM ${entry.cm ?? "–"} | TCG ${entry.tcg ?? "–"} | PSA9 ${entry.psa9 ?? "–"} PSA10 ${entry.psa10 ?? "–"} · ${entry.source}`);
    } catch (e) { err++; if (validate) console.log(`  ! ${j.id} — ${e.message}`); }
    await sleep(250);
  }
  console.log(`Résultat : ${ok} prix (${cmN} CardMarket, ${tcgN} TCGplayer), ${miss} sans prix, ${err} erreurs`);
  if (validate) return;
  const payload = { generatedAt: new Date().toISOString(), count: ok, cards: out };
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + "\n");
  console.log(`✅ prices.json écrit — ${ok} cartes`);
}
main().catch(e => { console.error("FATAL:", e); process.exit(1); });
