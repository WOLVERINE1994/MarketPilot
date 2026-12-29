import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { classifyBuildUp, breadth, moodBlocks, MoodTracker, breadthHistory, applyMoodFilter } from "../src/mood.js";
import { buildFnoUniverse } from "../src/smartapi.js";
import { istToMs } from "../src/time.js";

test("build-up rules and breadth labels", () => {
  assert.equal(classifyBuildUp(1.2, 5), "Long build-up");
  assert.equal(classifyBuildUp(-1.2, 5), "Short build-up");
  assert.equal(classifyBuildUp(1.2, -3), "Short covering");
  assert.equal(classifyBuildUp(-1.2, -3), "Long unwinding");
  assert.equal(classifyBuildUp(1, null), null);
  const b = breadth([...Array(40).fill(1), ...Array(172).fill(-1)]);
  assert.deepEqual([b.up, b.down, b.total, b.score, b.label], [40, 172, 212, -62, "BEARISH"]);
  assert.equal(breadth([1, -1, 1, -1, 0]).label, "MIXED");
  assert.match(moodBlocks("BUY", b), /Most stocks are falling right now \(172 of 212\)/);
  assert.equal(moodBlocks("SELL", b), null);
  assert.equal(moodBlocks("BUY", null), null);
});

test("F&O universe pairs each stock's NSE share with its nearest future", () => {
  const rows = [
    { exch_seg: "NFO", instrumenttype: "FUTSTK", name: "FORTIS", symbol: "FORTIS29DEC26FUT", token: "1", expiry: "29DEC2026", lotsize: "775" },
    { exch_seg: "NFO", instrumenttype: "FUTSTK", name: "FORTIS", symbol: "FORTIS26JAN27FUT", token: "2", expiry: "26JAN2027", lotsize: "775" },
    { exch_seg: "NFO", instrumenttype: "FUTSTK", name: "OLDCO", symbol: "OLDCO25NOV26FUT", token: "3", expiry: "25NOV2026", lotsize: "1" },
    { exch_seg: "NSE", instrumenttype: "", name: "FORTIS", symbol: "FORTIS-EQ", token: "14592" },
    { exch_seg: "NSE", instrumenttype: "", name: "OLDCO", symbol: "OLDCO-EQ", token: "9" },
  ];
  assert.deepEqual(buildFnoUniverse(rows, "2026-12-28"), [{ name: "FORTIS", eq: { exch: "NSE", token: "14592", symbol: "FORTIS-EQ" }, fut: { exch: "NFO", token: "1", symbol: "FORTIS29DEC26FUT", expiry: "2026-12-29", lotSize: 775 } }]);
});

test("mood tracker: breadth from share prices, build-up from Angel's list or our saved OI, refresh only during NSE hours", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mood-"));
  const u = ["A", "B", "C", "D"].map((n, i) => ({ name: n, eq: { exch: "NSE", token: `e${i}` }, fut: { exch: "NFO", token: `f${i}` } }));
  const px = { A: [105, 100], B: [95, 100], C: [90, 100], D: [98, 100] }, oi = { f0: 1100, f1: 1200, f2: 800, f3: 1000 };
  let t = istToMs("2026-12-28", "11:00"), useApi = false;
  const source = {
    universe: async () => u,
    quotes: async insts => new Map(insts.map(i => [`${i.exch}|${i.token}`, i.exch === "NSE" ? { ltp: px["ABCD"[+i.token[1]]][0], prevClose: px["ABCD"[+i.token[1]]][1] } : { oi: oi[i.token] }])),
    oiBuildup: async type => { if (!useApi) throw new Error("AB1004"); return type === "Short Built Up" ? [{ token: "f3", oi: 1300, oiChange: 300 }] : []; },
  };
  writeFileSync(path.join(dir, "fno-oi-2026-12-24.json"), JSON.stringify({ f0: 1000, f1: 1000, f2: 1000, f3: 1000 })); // last trading day's OI
  const m = new MoodTracker(source, { dataDir: dir, now: () => t });
  const mood = await m.refresh();
  assert.deepEqual([mood.up, mood.down, mood.score, mood.label, mood.buildupSource], [1, 3, -50, "BEARISH", "own"]);
  assert.deepEqual(mood.counts, { "Long build-up": 1, "Short covering": 0, "Short build-up": 1, "Long unwinding": 1 });
  assert.equal(mood.topUp[0].name, "A"); assert.equal(mood.topDown[0].name, "C");
  assert.equal(m.fresh().label, "BEARISH");
  t += 30000; assert.equal(await m.refresh(), mood); // throttled
  t = istToMs("2026-12-28", "16:30"); assert.equal(await m.refresh(), mood); // market closed: no refresh
  assert.equal(m.fresh(), null);
  // Angel's list wins for the stocks it covers.
  m.buildupApi = true; useApi = true; t = istToMs("2026-12-29", "10:00");
  const m2 = await m.refresh();
  assert.equal(m2.buildupSource, "angel");
  assert.equal(m2.topDown.find(s => s.name === "D").buildup, "Short build-up");
});

test("breadth history and the backtest mood filter", () => {
  const d1 = istToMs("2026-12-24", "09:15"), d2 = istToMs("2026-12-28", "09:15"), q = 15 * 60000;
  const stock = (prev, today) => [{ time: d1, close: prev }, { time: d2, close: today[0] }, { time: d2 + q, close: today[1] }];
  const hist = breadthHistory([stock(100, [99, 98]), stock(100, [97, 101]), stock(100, [95, 96])]);
  assert.deepEqual(hist.map(h => [h.time - d2, h.up, h.down, h.label]), [[q, 0, 3, "BEARISH"], [2 * q, 1, 2, "BEARISH"]]);
  const trades = [{ side: "BUY", entryTime: d2 + q + 1, pnl: -500 }, { side: "SELL", entryTime: d2 + 2 * q, pnl: 800 }, { side: "BUY", entryTime: d1 + q, pnl: 100 }];
  const { kept, skipped } = applyMoodFilter(trades, hist, 20);
  assert.deepEqual(skipped.map(t => t.pnl), [-500]); // CALL against a falling market
  assert.deepEqual(kept.map(t => t.pnl).sort(), [100, 800]); // no breadth yet that day → kept
});

test("money flow and the one-line answer for index traders", async () => {
  const { moneyFlow, verdict } = await import("../src/mood.js");
  const stocks = [{ buildup: "Long build-up", valueCr: 100 }, { buildup: "Short covering", valueCr: 20 }, { buildup: "Short build-up", valueCr: 400 }, { buildup: "Long unwinding", valueCr: 80 }, { buildup: null, valueCr: 0 }];
  assert.deepEqual(moneyFlow(stocks), { buy: 120, sell: 480, newBuy: 100, cover: 20, newSell: 400, exit: 80, score: -60 });
  assert.equal(moneyFlow([{ buildup: null }]).score, null);
  const sell = verdict({ total: 200, score: -50, flow: { score: -60 }, indices: [{ buildup: "Short build-up" }] });
  assert.deepEqual([sell.side, sell.strength, sell.headline], ["PUT", "Strong", "Big players are SELLING"]);
  const mixed = verdict({ total: 200, score: 30, flow: { score: -40 }, indices: [] });
  assert.equal(mixed.side, null);
  assert.equal(verdict({ total: 200, score: 25, flow: { score: null }, indices: [] }).side, "CALL"); // first day: breadth only
});

test("F&O universe also includes Nifty and Sensex futures", () => {
  const rows = [
    { exch_seg: "NFO", instrumenttype: "FUTIDX", name: "NIFTY", symbol: "NIFTY29DEC26FUT", token: "5", expiry: "29DEC2026", lotsize: "65" },
    { exch_seg: "BFO", instrumenttype: "FUTIDX", name: "SENSEX", symbol: "SENSEX29DEC26FUT", token: "6", expiry: "29DEC2026", lotsize: "20" },
    { exch_seg: "NFO", instrumenttype: "FUTIDX", name: "NIFTYNXT50", symbol: "X", token: "7", expiry: "29DEC2026", lotsize: "1" },
  ];
  assert.deepEqual(buildFnoUniverse(rows, "2026-12-28").map(u => [u.name, u.index, u.fut.exch]), [["NIFTY", true, "NFO"], ["SENSEX", true, "BFO"]]);
});

test("commodities: big MCX contracts tracked until night, matched to the mini you trade, and shown in alerts", async () => {
  const rows = [{ exch_seg: "MCX", instrumenttype: "FUTCOM", name: "CRUDEOIL", symbol: "CRUDEOIL19JAN27FUT", token: "8", expiry: "19JAN2027", lotsize: "100" },
    { exch_seg: "MCX", instrumenttype: "FUTCOM", name: "CRUDEOILM", symbol: "CRUDEOILM19JAN27FUT", token: "9", expiry: "19JAN2027", lotsize: "10" }];
  assert.deepEqual(buildFnoUniverse(rows, "2026-12-28").map(u => [u.name, u.commodity]), [["CRUDEOIL", true]]);
  const dir = mkdtempSync(path.join(tmpdir(), "mood-"));
  let t = istToMs("2026-12-28", "11:00"), crude = { ltp: 5300, prevClose: 5200, oi: 12000 };
  const u = [{ name: "A", eq: { exch: "NSE", token: "e0" }, fut: { exch: "NFO", token: "f0" } }, { name: "CRUDEOIL", commodity: true, fut: { exch: "MCX", token: "c0" } }];
  let quoted = [];
  const source = { universe: async () => u, previousOi: async () => ({ f0: 1000, c0: 10000 }),
    quotes: async insts => { quoted = insts.map(i => i.token); return new Map(insts.map(i => [`${i.exch}|${i.token}`, i.token === "c0" ? crude : i.exch === "NSE" ? { ltp: 101, prevClose: 100 } : { oi: 1100 }])); } };
  const m = new MoodTracker(source, { dataDir: dir, now: () => t, commodities: true });
  await m.refresh();
  assert.equal(m.mood.commodities[0].buildup, "Long build-up");
  assert.equal(m.mood.commodities[0].valueCr, 1.06); // 2000 more × ₹5,300
  assert.equal(m.commodity("CRUDEOILM").name, "CRUDEOIL");
  // Evening: NSE closed, crude still updates (and only crude is asked for).
  t = istToMs("2026-12-28", "20:00"); crude = { ltp: 5150, prevClose: 5200, oi: 13000 };
  await m.refresh();
  assert.deepEqual(quoted, ["c0"]);
  assert.equal(m.commodity("CRUDEOILM").buildup, "Short build-up");
  assert.equal(m.mood.total, 1); assert.equal(m.fresh(), null); // stock mood not used for evening alerts
  const { entryMessage } = await import("../src/messages.js");
  const msg = entryMessage({ label: "Crude Oil Mini", side: "BUY", unit: "barrel", commodityFlow: m.commodity("CRUDEOILM"),
    plan: { kind: "FUTURES", verdict: "BUY", lots: 1, careful: [], skip: [] } });
  assert.match(msg, /⚠️ Big money is on the other side: in CRUDEOIL futures big players are selling/);
});

test("stock scanner: strength score, choppy filter, ranked boards and sector flow", async () => {
  const { scoreStock, scanStocks } = await import("../src/mood.js");
  const strong = scoreStock({ pct: 3, oiPct: 6, buildup: "Long build-up", ltp: 110, high: 110, low: 100 });
  assert.deepEqual(strong, { side: "BULLISH", score: 100 });
  assert.equal(scoreStock({ pct: -0.2, ltp: 99.8, high: 100.5, low: 99.7 }).side, "CHOPPY"); // tiny move
  assert.equal(scoreStock({ pct: -1.5, oiPct: 4, buildup: "Short build-up", ltp: 98.5, high: 100, low: 98.4 }).side, "BEARISH");
  const scan = scanStocks([
    { name: "SBIN", pct: 2.8, oiPct: 5, buildup: "Long build-up", valueCr: 90, ltp: 842, high: 845, low: 820 },
    { name: "HDFCBANK", pct: 1, oiPct: 1, buildup: "Long build-up", valueCr: 40, ltp: 1700, high: 1710, low: 1680 },
    { name: "INFY", pct: -2.4, oiPct: 4, buildup: "Short build-up", valueCr: 60, ltp: 1500, high: 1540, low: 1498 },
    { name: "ITC", pct: 0.1, ltp: 400, high: 401, low: 399 },
  ], 1);
  assert.deepEqual([scan.bullish, scan.bearish, scan.choppy], [2, 1, 1]);
  assert.deepEqual(scan.bull.map(s => [s.rank, s.name]), [[1, "SBIN"], [2, "HDFCBANK"]]);
  assert.equal(scan.bear[0].sector, "IT");
  assert.deepEqual(scan.sectors.map(g => [g.sector, g.flowCr]), [["Banks", 130], ["FMCG", 0], ["IT", -60]]);
});

test("order flow: each stock's move recorded every refresh, kept across a restart, thinned for the screen", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "flow-"));
  let t = istToMs("2026-12-29", "09:20"), px = 101;
  const u = [{ name: "SBIN", eq: { exch: "NSE", token: "e0" }, fut: { exch: "NFO", token: "f0" } }];
  const source = { universe: async () => u, previousOi: async () => ({}), quotes: async insts => new Map(insts.map(i => [`${i.exch}|${i.token}`, i.exch === "NSE" ? { ltp: px, prevClose: 100, vwap: 100.5, high: px, low: 99 } : { oi: 0 }])) };
  const m = new MoodTracker(source, { dataDir: dir, now: () => t });
  for (let i = 0; i < 4; i++) { await m.refresh(); t += 60000; px += 0.5; }
  assert.deepEqual(m.scan.flow.paths.SBIN, [1, 1.5, 2, 2.5]);
  assert.equal(m.scan.flow.bull.at(-1), 1);
  const m2 = new MoodTracker(source, { dataDir: dir, now: () => t }); // restart: saved at refresh 1 and 4
  await m2.refresh();
  assert.deepEqual(m2.scan.flow.paths.SBIN, [1, 1.5, 2, 2.5, 3]);
  m.flow.times = Array.from({ length: 300 }, (_, i) => i); m.flow.bull = m.flow.bear = m.flow.times; m.flow.paths = { SBIN: m.flow.times };
  assert.ok(m.flowView().times.length <= 81);
});
