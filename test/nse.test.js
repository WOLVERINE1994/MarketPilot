import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseBanList, parseNseDate, parseEvents, NseInfo } from "../src/nse.js";
import { scanStocks } from "../src/mood.js";
import { istToMs } from "../src/time.js";

test("NSE ban list and event calendar parsing", () => {
  assert.deepEqual(parseBanList("Securities in Ban For Trade Date 01-JAN-2027:\r\n1,SAIL\r\n2,rblbank\r\n"), ["SAIL", "RBLBANK"]);
  assert.deepEqual(parseBanList("Securities in Ban For Trade Date 01-JAN-2027: NIL"), []);
  assert.equal(parseNseDate("2-Jan-2027"), "2027-01-02");
  const ev = parseEvents([
    { symbol: "TCS", purpose: "Financial Results/Dividend", date: "09-Jan-2027" },
    { symbol: "SBIN", purpose: "Fund Raising", bm_desc: "to consider fund raising", date: "02-Jan-2027" },
    { symbol: "OLD", purpose: "Results", date: "30-Dec-2026" },
    { symbol: "FAR", purpose: "Results", date: "20-Jan-2027" },
  ], "2027-01-01");
  assert.deepEqual(ev, { SBIN: [{ day: "2027-01-02", purpose: "Fund Raising" }] }); // TCS on the 9th is beyond 7 days
});

test("NSE info: fetched once a day, saved, and quiet when NSE doesn't answer", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "nse-"));
  let calls = 0, t = istToMs("2027-01-01", "09:20");
  const fetchFn = async url => { calls++;
    if (url.endsWith(".csv")) return { text: async () => "Securities in Ban For Trade Date 01-JAN-2027:\n1,SAIL" };
    if (url.endsWith("nseindia.com/")) return { headers: { getSetCookie: () => ["nsit=abc; Path=/", "bm_sv=x; Path=/"] } };
    return { json: async () => [{ symbol: "SBIN", purpose: "Financial Results", date: "01-Jan-2027" }] };
  };
  const n = new NseInfo({ dataDir: dir, now: () => t, fetchFn });
  const d = await n.get();
  assert.deepEqual([d.ban, d.events.SBIN[0].purpose, calls], [["SAIL"], "Results", 3]);
  await n.get(); assert.equal(calls, 3);
  const again = new NseInfo({ dataDir: dir, now: () => t, fetchFn: async () => { throw new Error("offline"); } });
  assert.deepEqual((await again.get()).ban, ["SAIL"]); // from today's saved file
  const off = new NseInfo({ dataDir: mkdtempSync(path.join(tmpdir(), "nse-")), now: () => t, fetchFn: async () => { throw new Error("offline"); } });
  assert.equal(await off.get(), null);
});

test("scanner marks banned stocks and results days, and keeps them out of Focus", () => {
  const mk = (name, pct) => ({ name, pct, ltp: 100 + pct, high: 100 + pct, low: 99, vwap: 99.5 });
  const t = istToMs("2027-01-01", "11:00");
  const scan = scanStocks([mk("SAIL", 3), mk("SBIN", 2.8), mk("TCS", 2.6), mk("INFY", 2.4), mk("HDFCBANK", 2.2)], t,
    { ban: ["SAIL"], events: { SBIN: [{ day: "2027-01-02", purpose: "Results" }], TCS: [{ day: "2027-01-08", purpose: "Results" }] } });
  assert.deepEqual(scan.bull.map(s => s.name), ["SAIL", "SBIN", "TCS", "INFY", "HDFCBANK"]);
  assert.equal(scan.bull[0].ban, true);
  assert.deepEqual(scan.bull[1].event, { day: "2027-01-02", purpose: "Results", inDays: 1 });
  assert.deepEqual(scan.focusBull.map(s => s.name), ["TCS", "INFY", "HDFCBANK"]);
  assert.equal(scan.nse.ban, 1);
});
