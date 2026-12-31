/**
 * Two daily safety checks from NSE's public website (best effort: if NSE doesn't answer, the
 * screen just doesn't show them):
 *   - F&O ban list: stocks where no new futures/options positions are allowed today.
 *   - Event calendar: results and board meetings coming up, when prices can jump wildly.
 * Both are fetched once a day and saved in data/nse-<day>.json.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { istDay } from "./time.js";

const MON = { JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06", JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12" };
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

/** "Securities in Ban For Trade Date 01-JAN-2027:\n1,SAIL\n2,RBLBANK" → ["SAIL", "RBLBANK"] */
export function parseBanList(csv) {
  return String(csv).split(/\r?\n/).map(l => l.split(",")).filter(p => p.length >= 2 && /^\d+$/.test(p[0].trim())).map(p => p[1].trim().toUpperCase()).filter(Boolean);
}

/** "02-Jan-2027" → "2027-01-02" */
export function parseNseDate(s) {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})/.exec(String(s).trim());
  return m && MON[m[2].toUpperCase()] ? `${m[3]}-${MON[m[2].toUpperCase()]}-${m[1].padStart(2, "0")}` : null;
}

/** NSE event calendar rows → { SYMBOL: [{ day, purpose }] } for the next `days` days. */
export function parseEvents(rows, today, days = 7) {
  const end = new Date(`${today}T00:00:00Z`); end.setUTCDate(end.getUTCDate() + days);
  const out = {};
  for (const r of Array.isArray(rows) ? rows : []) {
    const day = parseNseDate(r.date), sym = String(r.symbol || "").toUpperCase();
    if (!day || !sym || day < today || day > end.toISOString().slice(0, 10)) continue;
    const purpose = /result/i.test(`${r.purpose} ${r.bm_desc}`) ? "Results" : String(r.purpose || "Board meeting").replace(/\s+/g, " ").trim().slice(0, 60);
    (out[sym] ??= []).push({ day, purpose });
  }
  for (const k of Object.keys(out)) out[k].sort((a, b) => a.day.localeCompare(b.day));
  return out;
}

/** Days from today to `day` (0 = today). */
export const daysAway = (today, day) => Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000);

export class NseInfo {
  constructor({ dataDir, now = () => Date.now(), fetchFn = globalThis.fetch } = {}) { Object.assign(this, { dataDir, now, fetchFn }); this.data = null; this.tried = null; }

  async get() {
    const day = istDay(this.now());
    if (this.data?.day === day) return this.data;
    const file = this.dataDir ? path.join(this.dataDir, `nse-${day}.json`) : null;
    if (file) try { const d = JSON.parse(readFileSync(file, "utf8")); if (d.day === day) return (this.data = d); } catch { /* fetch below */ }
    if (this.tried && this.now() - this.tried < 30 * 60000) return this.data?.day === day ? this.data : null; // retry every 30 min
    this.tried = this.now();
    const d = { day, ban: null, events: null };
    try { d.ban = parseBanList(await (await this.fetchFn("https://nsearchives.nseindia.com/content/fo/fo_secban.csv", { headers: { "User-Agent": UA } })).text()); } catch { /* not available */ }
    try {
      const home = await this.fetchFn("https://www.nseindia.com/", { headers: { "User-Agent": UA, Accept: "text/html" } });
      const cookie = (home.headers.getSetCookie?.() ?? [home.headers.get("set-cookie")].filter(Boolean)).map(c => c.split(";")[0]).join("; ");
      const r = await this.fetchFn("https://www.nseindia.com/api/event-calendar", { headers: { "User-Agent": UA, Accept: "application/json", Referer: "https://www.nseindia.com/", Cookie: cookie } });
      d.events = parseEvents(await r.json(), day);
    } catch { /* not available */ }
    if (d.ban || d.events) {
      this.data = d;
      if (file) { mkdirSync(this.dataDir, { recursive: true }); writeFileSync(file, JSON.stringify(d)); }
    }
    return d.ban || d.events ? d : null;
  }
}
