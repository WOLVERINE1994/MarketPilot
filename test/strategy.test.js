import { test } from "node:test";
import assert from "node:assert/strict";
import { Strategy } from "../src/strategy.js";
import { backtest, stats, applyDailyRules } from "../src/backtest.js";
import { readConfig, PRODUCTS } from "../src/config.js";
import { istToMs } from "../src/time.js";

const cfg = readConfig({}).strategy; // defaults: 5m, EMA 9/21/50, RSI 14, ATR 14, 1.5 ATR stop, 2R
const T0 = istToMs("2026-11-16", "09:15");
const step = 5 * 60000;

/** Flat chop (no trades), a dip (one SELL), then a choppy rise (SELL reversed, then BUY). */
function series() {
  const closes = [];
  let p = 100;
  for (let i = 0; i < 60; i++) closes.push(p += (i % 2 ? 0.2 : -0.2));
  for (let i = 0; i < 10; i++) closes.push(p -= 0.35);
  for (let i = 0; i < 25; i++) closes.push(p += (i % 3 === 2 ? -0.5 : 0.9));
  return closes.map((c, i) => ({ time: T0 + i * step, open: c - 0.1, high: c + 0.3, low: c - 0.3, close: c, volume: 10 }));
}

test("strategy buys on a fresh EMA crossover in the trend direction with an ATR stop and 2R target", () => {
  const s = new Strategy(cfg);
  const entries = [];
  for (const c of series()) entries.push(...s.onCandle(c).filter(e => e.type === "ENTRY"));
  assert.deepEqual(entries.map(x => x.side), ["SELL", "BUY"]); // the flat chop part produced no trades
  const e = entries[1];
  assert.equal(e.side, "BUY");
  assert.ok(e.stop < e.price && e.target > e.price);
  assert.ok(Math.abs((e.target - e.price) - 2 * (e.price - e.stop)) < 1e-9);
  assert.match(e.reason, /EMA 9 crossed above EMA 21/);
  assert.equal(s.status().note, "In long trade — watching stop and target");
  // A live tick through the stop closes the trade at the stop.
  const [exit] = s.onPrice(e.stop - 1, e.time + 60000);
  assert.equal(exit.type, "EXIT"); assert.equal(exit.reason, "Stop-loss hit");
  assert.ok(Math.abs(exit.points + (e.price - e.stop) + 1) < 1e-9);
  assert.equal(s.position, null);
});

test("breakeven trail, target exit and square-off", () => {
  const s = new Strategy(cfg);
  for (const c of series()) s.onCandle(c);
  const p = s.position;
  assert.ok(p, "expected an open position");
  const [trail] = s.onPrice(p.entry + p.risk * 1.01, p.time + 60000);
  assert.equal(trail.type, "TRAIL"); assert.equal(s.position.stop, p.entry);
  const [be] = s.onPrice(p.entry, p.time + 120000);
  assert.equal(be.reason, "Breakeven stop hit"); assert.equal(be.points, 0);

  const s2 = new Strategy(cfg);
  for (const c of series()) s2.onCandle(c);
  const [hit] = s2.onPrice(s2.position.target + 0.5, s2.position.time + 60000);
  assert.equal(hit.reason, "Target hit");

  const s3 = new Strategy(cfg);
  for (const c of series()) s3.onCandle(c);
  const [sq] = s3.onPrice(s3.position.entry, istToMs("2026-11-16", "23:16"));
  assert.equal(sq.reason, "Intraday square-off time");
});

test("no entries outside the entry window", () => {
  const late = { ...cfg, entryStart: "09:00", entryEnd: "09:30" };
  const s = new Strategy(late);
  for (const c of series()) assert.equal(s.onCandle(c).filter(e => e.type === "ENTRY").length, 0);
});

test("backtest replays the same strategy with intrabar stop-first fills and reports honest stats", () => {
  const ones = [];
  for (const c of series()) for (let m = 0; m < 5; m++) ones.push({ ...c, time: c.time + m * 60000 });
  const product = PRODUCTS.CRUDEOILM, risk = { costPerTrade: 60 };
  const fut = backtest(ones, { strategy: cfg, risk, product, mode: "FUTURES" });
  const opt = backtest(ones, { strategy: cfg, risk, product, mode: "OPTIONS" });
  assert.ok(fut.trades.length >= 1);
  const t = fut.trades[0];
  assert.equal(t.pnl, Math.round((t.points * 10 - 60) * 100) / 100);
  assert.equal(opt.trades[0].pnl, Math.round((t.points * 0.5 * 10 - 60) * 100) / 100);
  const st = stats([{ pnl: 100, exitTime: T0 }, { pnl: -50, exitTime: T0 }, { pnl: -50, exitTime: T0 + 86400000 }, { pnl: 200, exitTime: T0 + 86400000 }]);
  assert.deepEqual([st.trades, st.winRate, st.net, st.profitFactor, st.maxDrawdown, st.worstLosingStreak, st.greenDays, st.redDays], [4, 50, 200, 3, 100, 2, 2, 0]);
});

test("daily rules skip the rest of a day after the loss limit or trade cap", () => {
  const d1 = istToMs("2026-11-16", "10:00"), d2 = istToMs("2026-11-17", "10:00");
  const t = (time, pnl) => ({ entryTime: time, exitTime: time + 60000, pnl });
  const trades = [t(d1, -900), t(d1 + 1e6, -700), t(d1 + 2e6, 3000), t(d2, 100), t(d2 + 1e6, 100), t(d2 + 2e6, 100), t(d2 + 3e6, 100), t(d2 + 4e6, 100)];
  const { taken, skipped } = applyDailyRules(trades, { dailyLossLimit: 1500, maxTradesPerDay: 4 });
  assert.equal(taken.length, 6); // day 1: two losses hit -1600, third signal skipped; day 2: capped at 4
  assert.deepEqual(skipped.map(x => x.pnl), [3000, 100]);
});

test("breakeven can cover costs (capped at 0.3 R) and the trailing stop only tightens", () => {
  const s = new Strategy({ ...cfg, breakevenCoverCosts: true, costPoints: 0.2, trailAtr: 1 });
  for (const c of series()) s.onCandle(c);
  const p = s.position, atrNow = s.currentAtr();
  const [be] = s.onPrice(p.entry + p.risk * 1.01, p.time + 60000);
  assert.equal(be.reason, "Stop moved to entry + costs (breakeven)");
  assert.ok(Math.abs(s.position.stop - (p.entry + Math.min(0.2, 0.3 * p.risk))) < 1e-9);
  // Price runs further: the stop trails 1 ATR behind the best price.
  const best = p.entry + p.risk * 1.6;
  const trail = s.onPrice(best, p.time + 120000);
  assert.equal(trail[0].reason, "Trailing stop raised");
  assert.ok(Math.abs(s.position.stop - (best - atrNow)) < 1e-9);
  const raised = s.position.stop;
  assert.deepEqual(s.onPrice(best - 0.1, p.time + 180000), []); // never loosens
  assert.equal(s.position.stop, raised);
  const [out] = s.onPrice(raised - 0.01, p.time + 240000);
  assert.equal(out.reason, "Trailing stop hit"); assert.ok(out.points > 0);
});

test("pullback entries add a trade in an established trend after a dip to the slow EMA", () => {
  // Long steady uptrend (no fresh crossover), then a dip to the 21-EMA and a bullish close.
  const closes = [];
  let p = 100;
  for (let i = 0; i < 80; i++) closes.push(p += (i % 4 === 3 ? -0.3 : 0.5));
  const mk = (c, i, o = c - 0.1, l = c - 0.3) => ({ time: T0 + i * step, open: o, high: c + 0.3, low: l, close: c, volume: 1 });
  const base = closes.map((c, i) => mk(c, i));
  const plain = new Strategy({ ...cfg, entryStart: "09:00", entryEnd: "23:00", squareOff: "23:30" });
  const pull = new Strategy({ ...cfg, entryStart: "09:00", entryEnd: "23:00", squareOff: "23:30", pullbackEntries: true });
  plain.warm(base); pull.warm(base);
  const slow = pull.ind.slow.at(-1), fast = pull.ind.fast.at(-1);
  const dip = mk(slow + 0.2, 80, slow + 0.6, slow - 0.05);    // low touches the slow EMA
  const resume = mk(fast + 0.8, 81, fast - 0.2, fast - 0.4);  // closes back above the fast EMA
  assert.equal(plain.onCandle(dip).length + plain.onCandle(resume).length, 0);
  pull.onCandle(dip);
  const [entry] = pull.onCandle(resume);
  assert.equal(entry?.type, "ENTRY"); assert.equal(entry.side, "BUY"); assert.match(entry.reason, /Pullback to EMA 21 in an uptrend/);
});

test("optimizer splits trades into learn/check periods and only qualifies settings profitable in both", async () => {
  const { optimize } = await import("../src/backtest.js");
  const ones = [];
  for (const c of series()) for (let m = 0; m < 5; m++) ones.push({ ...c, time: c.time + m * 60000 });
  const res = optimize(ones, { base: cfg, risk: { costPerTrade: 60, dailyLossLimit: 1500, maxTradesPerDay: 4 }, product: PRODUCTS.CRUDEOILM, mode: "FUTURES", grid: [{ timeframe: 5 }, { timeframe: 15 }] });
  assert.equal(res.rows.length, 2);
  for (const r of res.rows) { assert.ok("learn" in r && "check" in r && "all" in r); assert.equal(r.qualifies, false); } // too few trades to qualify
  assert.equal(res.firstDay, "2026-11-16");
});

test("opening-range breakout enters once when price closes above the first 15 minutes' range", () => {
  const icfg = { ...cfg, ...readConfig({}).indexSession, orbEntries: true, orbMinutes: 15 };
  const prev = istToMs("2026-11-27", "09:15"), today = istToMs("2026-11-30", "09:15");
  const hist = [];
  let p = 100;
  for (let i = 0; i < 75; i++) { p += (i % 3 === 2 ? -0.15 : 0.2); hist.push({ time: prev + i * step, open: p - 0.1, high: p + 0.2, low: p - 0.2, close: p, volume: 0 }); }
  const s = new Strategy(icfg), plain = new Strategy({ ...icfg, orbEntries: false });
  s.warm(hist); plain.warm(hist);
  const lvl = p;
  const range = [0, 1, 2].map(k => ({ time: today + k * step, open: lvl, high: lvl + 0.5, low: lvl - 0.5, close: lvl + 0.1, volume: 0 }));
  for (const c of range) { assert.deepEqual(s.onCandle(c).filter(e => e.type === "ENTRY"), []); plain.onCandle(c); }
  assert.equal(s.orb.complete, true); assert.equal(s.orb.high, lvl + 0.5);
  const breakout = { time: today + 3 * step, open: lvl + 0.3, high: lvl + 1.6, low: lvl + 0.2, close: lvl + 1.5, volume: 0 };
  const [e] = s.onCandle(breakout).filter(x => x.type === "ENTRY");
  assert.equal(e?.side, "BUY"); assert.match(e.reason, /Broke above the opening range/);
  assert.equal(plain.onCandle(breakout).filter(x => x.type === "ENTRY").length, 0); // off by default
  assert.equal(s.orb.longDone, true);
});

test("failed breakout exits at once; 2-candle confirmation waits for a second close beyond the range", () => {
  const base = { ...cfg, ...readConfig({}).indexSession, orbEntries: true, orbMinutes: 15 };
  const prev = istToMs("2026-11-27", "09:15"), today = istToMs("2026-11-30", "09:15");
  const make = extra => {
    const s = new Strategy({ ...base, ...extra });
    const hist = []; let p = 100;
    for (let i = 0; i < 75; i++) { p += (i % 3 === 2 ? -0.15 : 0.2); hist.push({ time: prev + i * step, open: p - 0.1, high: p + 0.2, low: p - 0.2, close: p, volume: 0 }); }
    s.warm(hist);
    for (let k = 0; k < 3; k++) s.onCandle({ time: today + k * step, open: p, high: p + 0.5, low: p - 0.5, close: p + 0.1, volume: 0 });
    return { s, lvl: p };
  };
  const bar = (k, o, c, lvl) => ({ time: today + k * step, open: lvl + o, high: lvl + Math.max(o, c) + 0.1, low: lvl + Math.min(o, c) - 0.1, close: lvl + c, volume: 0 });

  const a = make({});
  const [entry] = a.s.onCandle(bar(3, 0.3, 1.5, a.lvl)).filter(e => e.type === "ENTRY");
  assert.equal(entry.side, "BUY"); assert.equal(a.s.position.kind, "ORB");
  const [out] = a.s.onCandle(bar(4, 1.4, 0.2, a.lvl)); // closes back below the range high (lvl + 0.5)
  assert.equal(out.type, "EXIT"); assert.equal(out.reason, "Breakout failed — price back inside the opening range");

  const b = make({ orbConfirm: true });
  assert.equal(b.s.onCandle(bar(3, 0.3, 1.5, b.lvl)).filter(e => e.type === "ENTRY").length, 0); // first close above: wait
  const [confirmed] = b.s.onCandle(bar(4, 1.5, 2.0, b.lvl)).filter(e => e.type === "ENTRY");
  assert.equal(confirmed?.side, "BUY"); assert.match(confirmed.reason, /confirmed by 2 candles/);
});
