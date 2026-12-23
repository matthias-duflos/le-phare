// Ingests ACTIVE NAVAREA broadcast warnings from NGA MSI (public domain,
// current) and keeps those relevant to maritime security. Unlike ASAM,
// this feed is alive. Run: node scripts/fetch-navarea.mjs
//
// When the JSON API is down (NGA maintenance since Nov 2026), falls back to
// NGA's own daily in-force memoranda (plain text, same five areas). If those
// fail too, the existing snapshot and its date are kept: one dead source must
// not block the other feeds.

import { readFileSync, writeFileSync } from "node:fs";

const URL_ = "https://msi.nga.mil/api/publications/broadcast-warn?status=active&output=json";
const HOSTILE =
  /attack|missile|drone|uav|usv|hostil|piracy|pirate|armed|seiz|hijack|mine danger|minefield|explos|jamming|gps interference|security threat|conflict|exclusion zone|avoid the area|warlike|firing|rocket|launching|gunnery|live fire|unexploded|ordnance|suspicious approach|military exercise|hazardous operations/i;

const OUT = new URL("../public/data/navarea.json", import.meta.url);
const MEMO_BASE = "https://msi.nga.mil/apology_objects/DailyMem";
// memo file -> [series name in the text, navArea code used by the API]
const MEMOS = {
  IV: ["NAVAREA IV", "4"],
  XII: ["NAVAREA XII", "12"],
  LAN: ["HYDROLANT", "A"],
  PAC: ["HYDROPAC", "P"],
  ARC: ["HYDROARC", "C"],
};
const MONTHS = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(" ");

const get = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
};

async function fromApi() {
  const data = await (await get(URL_)).json();
  if (!Array.isArray(data["broadcast-warn"])) throw new Error("unexpected JSON shape");
  return { fetched: new Date().toISOString().slice(0, 10), all: data["broadcast-warn"] };
}

// Each memo: "<SERIES> IN FORCE AS OF 061440Z NOV 26." (the
// year is sometimes missing), a notice, then
// warnings as a date line, an identifier line ("HYDROPAC 3155/26.") and text.
function parseMemo(raw, [series, navArea]) {
  const text = raw.replace(/\r/g, "");
  const head = text.match(/^(.+?) IN FORCE AS OF (\d{2})\d{4}Z ([A-Z]{3})(?: (\d{2}))?\b/m);
  const month = head ? MONTHS.indexOf(head[3]) + 1 : 0;
  if (!head || head[1].trim() !== series || !month) {
    throw new Error(`${series}: unrecognized memo, ${raw.length} chars, starts ${JSON.stringify(raw.trim().slice(0, 160))}`);
  }
  const day = `${String(month).padStart(2, "0")}-${head[2]}`;
  // no year given: the most recent such date (one day of clock slack)
  const limit = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const thisYear = Number(limit.slice(0, 4));
  const year = head[4] ? 2000 + Number(head[4]) : `${thisYear}-${day}` <= limit ? thisYear : thisYear - 1;
  const asOf = `${year}-${day}`;

  // an identifier follows a date line or a blank line; anything else is a
  // reference inside another warning ("CANCEL ... HYDROPAC 799/25.")
  const ID = new RegExp(
    `^(?:(\\d{6}Z [A-Z]{3})(?: (\\d{2}))?\\.?[ \\t]*\\n|(?<=\\n[ \\t]*\\n))${series} (\\d+)/(\\d{2})(?:\\(\\d+\\))*\\.?[ \\t]*$`,
    "gm",
  );
  const ids = [...text.matchAll(ID)];
  if (!ids.length) throw new Error(`${series}: no warning found in memo`);
  const all = ids.map((m, i) => ({
    navArea,
    msgNumber: Number(m[3]),
    msgYear: 2000 + Number(m[4]),
    issueDate: m[1] ? `${m[1]} 20${m[2] ?? m[4]}` : null,
    text: text.slice(m.index + m[0].length, ids[i + 1]?.index).trim(),
  }));
  const lines = text.match(new RegExp(`^${series} \\d+/\\d+`, "gm")).length;
  console.log(`navarea: ${series} memo as of ${asOf}, ${all.length} warnings (${lines} identifier-like lines)`);
  return { asOf, all };
}

async function fromMemos() {
  const results = await Promise.allSettled(
    Object.entries(MEMOS).map(async ([file, area]) =>
      parseMemo(await (await get(`${MEMO_BASE}${file}.txt`)).text(), area),
    ),
  );
  const failed = results.filter((r) => r.status === "rejected");
  if (failed.length) throw new Error(failed.map((r) => r.reason.message).join(" | "));
  const memos = results.map((r) => r.value);
  // date the snapshot by the oldest memo, never by today
  return { fetched: memos.map((m) => m.asOf).sort()[0], all: memos.flatMap((m) => m.all) };
}

let snapshot = null;
for (const [name, load] of [["API", fromApi], ["daily memoranda", fromMemos]]) {
  try {
    snapshot = await load();
    console.log(`navarea: source = NGA ${name}, as of ${snapshot.fetched}`);
    break;
  } catch (e) {
    console.log(`navarea: NGA ${name} unavailable (${e.message})`);
  }
}
const previous = JSON.parse(readFileSync(OUT, "utf8")).fetched;
if (!snapshot || snapshot.fetched < previous) {
  // ::warning:: shows up on the GitHub Actions run page
  console.log(`::warning::navarea: no newer NGA data, keeping the ${previous} snapshot`);
  process.exit(0);
}
const { fetched, all } = snapshot;

// positions quoted in warning texts, e.g. "12-34.56N 043-21.10E" or
// "12-34N 043-21E" — enough to put each warning on the map
const COORD = /(\d{1,2})-(\d{2}(?:\.\d+)?)\s*([NS])[\s,]+(\d{1,3})-(\d{2}(?:\.\d+)?)\s*([EW])/g;
const parsePoints = (text) => {
  const pts = [];
  for (const m of text.matchAll(COORD)) {
    const lat = (Number(m[1]) + Number(m[2]) / 60) * (m[3] === "S" ? -1 : 1);
    const lon = (Number(m[4]) + Number(m[5]) / 60) * (m[6] === "W" ? -1 : 1);
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) pts.push([Math.round(lat * 1000) / 1000, Math.round(lon * 1000) / 1000]);
    if (pts.length >= 12) break;
  }
  return pts;
};

const kept = all
  .filter((w) => w.text && HOSTILE.test(w.text))
  .map((w) => ({
    ref: `NAVAREA ${w.navArea} ${w.msgNumber}/${w.msgYear}`,
    navArea: w.navArea,
    year: w.msgYear,
    issued: w.issueDate ?? null,
    text: w.text.replace(/\s+/g, " ").trim().slice(0, 900),
    points: parsePoints(w.text),
  }))
  .sort((a, b) => b.year - a.year || String(b.ref).localeCompare(String(a.ref)));

writeFileSync(
  OUT,
  JSON.stringify({ fetched, total: all.length, warnings: kept }),
);
console.log(`navarea: ${kept.length} security-relevant of ${all.length} active warnings`);
