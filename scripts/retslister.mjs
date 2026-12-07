// Henter de offentlige retslister (straffesager) fra domstol.dk og skriver dem som JSON.
// Køres én gang i døgnet af GitHub Actions. Bruger kun Node's indbyggede fetch – ingen pakker.
// Brug: node scripts/retslister.mjs <output.json>
//
// Kun lister for perioder, der ikke er slut, gemmes. Retslister på internettet skal slettes
// senest to uger efter perioden (retslistebekendtgørelsen), så filen indeholder aldrig gamle lister.

import { writeFileSync } from "node:fs";

const BASE = "https://www.domstol.dk";
const COURTS = [
  { slug: "naestved",         name: "Retten i Næstved",          kind: "byret" },
  { slug: "nykoebingfalster", name: "Retten i Nykøbing Falster", kind: "byret" },
  { slug: "oestrelandsret",   name: "Østre Landsret",            kind: "landsret" }
];
const UA = "112-overblik/1.0 (journalistisk sagsoverblik; henter retslister én gang i døgnet)";
const POLITI_RE = /\b(\d{4}-\d{5}-\d{5}-\d{2})\b/;

const out = process.argv[2] || "retslister.json";
const todayDK = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Copenhagen" }).format(new Date()); // ÅÅÅÅ-MM-DD
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function htmlToText(html){
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h\d|\/tr|\/td|\/th|\/section|\/article|p|div|li|h\d|tr)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/&aelig;/g, "æ").replace(/&oslash;/g, "ø").replace(/&aring;/g, "å")
    .replace(/&AElig;/g, "Æ").replace(/&Oslash;/g, "Ø").replace(/&Aring;/g, "Å")
    .replace(/&sect;/g, "§").replace(/&ndash;/g, "–").replace(/&mdash;/g, "—").replace(/&hellip;/g, "…").replace(/&eacute;/g, "é").replace(/&shy;/g, "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .split("\n").map(l => l.replace(/[ \t ]+/g, " ").trim()).filter(Boolean).join("\n");
}
const iso = (d, m, y) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const hhmm = (h, m) => (h == null ? "" : `${String(h).padStart(2, "0")}:${m}`);
function hash(s){ let h = 2166136261; for(const ch of s){ h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); }
const field = (block, label) => {
  const m = block.match(new RegExp(label + "[ \\t]*:[ \\t]*([^\\n]*)", "i"));
  if(!m) return "";
  // Hvis et tomt felt efterfølges af næste felt på samme linje, så klip
  return m[1].split(/(?:^|\s)(?:Anklagemyndighed|Politiets\s+journal\s*nr\.?|Advokat|Dommer|Sagen drejer sig om|Retsmødet er)\s*:?/i)[0].trim();
};

// Byretternes ugelister: "DD-MM-ÅÅÅÅ kl.HH:MM - HH:MM. Retssal N. Rettens j.nr.: ..."
export function parseByret(text, court){
  const headerRe = /(\d{2})-(\d{2})-(\d{4})\s*kl\.?\s*(\d{1,2})[:.](\d{2})(?:\s*-\s*(\d{1,2})[:.](\d{2}))?\.?\s*([\s\S]{0,100}?)Rettens\s+j\.?\s*nr\.?\s*:?\s*([A-ZÆØÅa-zæøå0-9\-\/]+)/g;
  const heads = [...text.matchAll(headerRe)];
  const res = [];
  heads.forEach((h, i) => {
    const start = h.index + h[0].length;
    const end = i + 1 < heads.length ? heads[i + 1].index : text.length;
    let block = text.slice(start, end);
    const nextType = block.lastIndexOf("\nStraffesag");
    if(nextType > -1) block = block.slice(0, nextType);           // næste posts overskrift hører ikke med
    const before = text.slice(i ? heads[i - 1].index + heads[i - 1][0].length : 0, h.index);
    const types = before.match(/Straffesag[^\n]*/g);
    const pol = block.match(new RegExp("Politiets\\s+journal\\s*nr\\.?\\s*:?\\s*" + POLITI_RE.source.replace(/\\b/g, ""), "i"));
    const dato = iso(h[1], h[2], h[3]);
    const rettensJnr = h[9].replace(/[.,;]+$/, "");
    const m = {
      ret: court.name, dato, start: hhmm(h[4], h[5]), slut: hhmm(h[6], h[7]),
      sal: h[8].replace(/^[\s.,]+|[\s.,]+$/g, ""),
      rettensJnr, politiJnr: pol ? pol[1] : "",
      sagstype: types ? types[types.length - 1].replace(/^Straffesag,\s*/i, "").trim() : "",
      beskrivelse: field(block, "Sagen drejer sig om"),
      dommer: field(block, "Dommer"),
      anklagemyndighed: field(block, "Anklagemyndighed")
    };
    m.id = hash(`${court.slug}|${rettensJnr}|${dato}|${m.start}`);
    res.push(m);
  });
  return res;
}

// Landsrettens daglige lister har en anden opbygning; her bruges en forsigtig, generel tolkning:
// kun poster med både dato og politiets journalnummer tages med.
export function parseLandsret(text, court){
  const res = [];
  const chunks = text.split(/(?=\b\d{2}-\d{2}-\d{4}\b)/);
  for(const ch of chunks){
    const d = ch.match(/^(\d{2})-(\d{2})-(\d{4})/); const pol = ch.match(POLITI_RE);
    if(!d || !pol) continue;
    const t = ch.match(/\b(\d{1,2})[:.](\d{2})\b/);
    const sal = ch.match(/Retssal\s*[\w.]+/i);
    const sag = ch.match(/\b(S{1,2}-\d+[-\/]\d{2,4}(?:-OLR)?)\b/);
    const type = ch.match(/(Hovedforhandling|Mundtlig forhandling|Domsafsigelse|Retsmøde)[^\n]{0,60}/i);
    const dato = iso(d[1], d[2], d[3]);
    const m = { ret: court.name, dato, start: t ? hhmm(t[1], t[2]) : "", slut: "", sal: sal ? sal[0] : "",
      rettensJnr: sag ? sag[1] : "", politiJnr: pol[1], sagstype: type ? type[0].trim() : "", beskrivelse: "", dommer: "", anklagemyndighed: "" };
    m.id = hash(`${court.slug}|${m.rettensJnr || m.politiJnr}|${dato}|${m.start}`);
    res.push(m);
  }
  return res;
}

async function get(url){
  const r = await fetch(url, { headers: { "User-Agent": UA, "Accept": "text/html,*/*" } });
  if(!r.ok){
    const h = ["server","via","x-azure-ref","cf-ray","x-cache"].map(k => r.headers.get(k) ? `${k}=${r.headers.get(k).slice(0,40)}` : "").filter(Boolean).join(" ");
    const body = (await r.text()).replace(/<[^>]+>/g," ").replace(/\s+/g," ").slice(0,160);
    throw new Error(`${r.status} ${url} [${h}] ${body}`);
  }
  return { type: r.headers.get("content-type") || "", body: await r.text() };
}
function listLinks(html, court){
  const re = court.kind === "landsret"
    ? /href="([^"]*\/retslister\/[^"]*mediaId=\d+[^"]*)"/gi
    : new RegExp(`href="([^"]*\\/${court.slug}\\/retslister\\/[^"]*straffesager[^"]*)"`, "gi");
  return [...new Set([...html.matchAll(re)].map(m => new URL(m[1].replace(/&amp;/g, "&"), BASE).href))];
}

async function main(){
  const moder = [], perioder = [], status = [];
  for(const court of COURTS){
    const st = { ret: court.name, lister: 0, moeder: 0, fejl: "" };
    try{
      const index = await get(`${BASE}/${court.slug}/retslister/`);
      const links = listLinks(index.body, court);
      for(const url of links){
        await sleep(800);                                   // skånsomt over for domstol.dk
        let page;
        try{ page = await get(url); }catch(e){ continue; }
        if(!/html/i.test(page.type)){ st.fejl = `Listerne er ikke HTML (${page.type.split(";")[0]})`; continue; }
        const text = htmlToText(page.body);
        const per = text.match(/perioden\s+(\d{2})\.(\d{2})\.(\d{4})\s*-\s*(\d{2})\.(\d{2})\.(\d{4})/i);
        const found = court.kind === "landsret" ? parseLandsret(text, court) : parseByret(text, court);
        let fra = per ? iso(per[1], per[2], per[3]) : "", til = per ? iso(per[4], per[5], per[6]) : "";
        if(!per && found.length){ const ds = found.map(f => f.dato).sort(); fra = ds[0]; til = ds[ds.length - 1]; }
        if(!til || til < todayDK) continue;                 // perioden er slut – gem den ikke
        st.lister++;
        if(fra) perioder.push({ ret: court.name, fra, til });
        found.filter(f => f.dato >= todayDK).forEach(f => { if(!moder.some(x => x.id === f.id)) { moder.push(f); st.moeder++; } });
      }
    }catch(e){ st.fejl = String(e.message || e); }
    status.push(st);
    console.log(`${court.name}: ${st.lister} lister, ${st.moeder} retsmøder${st.fejl ? " – " + st.fejl : ""}`);
  }
  moder.sort((a, b) => (a.dato + a.start).localeCompare(b.dato + b.start));
  writeFileSync(out, JSON.stringify({ genereret: new Date().toISOString(), dato: todayDK, status, perioder, moder }, null, 1));
  console.log(`Skrev ${moder.length} retsmøder til ${out}`);
}

if(import.meta.url === `file://${process.argv[1]}`) main().catch(e => {
  console.error(e);
  writeFileSync(out, JSON.stringify({ genereret: new Date().toISOString(), dato: todayDK, status: [{ ret: "alle", fejl: String(e.message || e) }], perioder: [], moder: [] }));
});
