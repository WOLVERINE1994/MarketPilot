import { test } from "node:test";
import assert from "node:assert/strict";
import { totp, base32Decode } from "../src/totp.js";
import { parsePacket } from "../src/stream.js";
import { aggregate, CandleBuilder } from "../src/candles.js";
import { ema, rsi, atr } from "../src/indicators.js";
import { parseExpiry, istDay, istClock, istToMs } from "../src/time.js";
import { parseFeedTime } from "../src/smartapi.js";
import { selectContracts, pickOption, nearbyOptions } from "../src/contracts.js";
import { planTrade } from "../src/risk.js";
import { PRODUCTS, readConfig, productOverrides, resolveRisk } from "../src/config.js";
import { entryMessage } from "../src/messages.js";

test("TOTP matches the RFC 6238 SHA-1 test vectors", () => {
  const key = Buffer.from("12345678901234567890");
  assert.equal(totp(null, 59000, { key, digits: 8 }), "94287082");
  assert.equal(totp(null, 1111111109000, { key, digits: 8 }), "07081804");
  assert.equal(totp(null, 2000000000000, { key, digits: 8 }), "69279037");
  assert.deepEqual(base32Decode("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"), key);
  assert.equal(totp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 59000), "287082");
  assert.throws(() => base32Decode("not-base32!"));
});

function packet({ mode = 3, token = "449534", time = 1794800000000, ltp = 9123.45, volume = 1500, bid = 9123, ask = 9124 }) {
  const buf = Buffer.alloc(mode === 3 ? 379 : mode === 2 ? 123 : 51);
  buf[0] = mode; buf[1] = 5; buf.write(token, 2, "ascii");
  buf.writeBigInt64LE(BigInt(time), 35); buf.writeBigInt64LE(BigInt(Math.round(ltp * 100)), 43);
  if (mode >= 2) { buf.writeBigInt64LE(BigInt(volume), 67); buf.writeBigInt64LE(910000n, 115); }
  if (mode === 3) {
    buf.writeUInt16LE(1, 147); buf.writeBigInt64LE(10n, 149); buf.writeBigInt64LE(BigInt(bid * 100), 157);
    buf.writeUInt16LE(0, 247); buf.writeBigInt64LE(20n, 249); buf.writeBigInt64LE(BigInt(ask * 100), 257);
  }
  return buf;
}

test("parses SmartAPI V2 LTP and Snap Quote packets (paise → rupees)", () => {
  const snap = parsePacket(packet({}));
  assert.equal(snap.token, "449534"); assert.equal(snap.exch, "MCX"); assert.equal(snap.key, "MCX|449534"); assert.equal(snap.ltp, 9123.45); assert.equal(snap.time, 1794800000000);
  assert.equal(snap.volume, 1500); assert.equal(snap.bid, 9123); assert.equal(snap.ask, 9124); assert.equal(snap.prevClose, 9100);
  const ltp = parsePacket(packet({ mode: 1 }).buffer.slice(0, 51));
  assert.equal(ltp.ltp, 9123.45); assert.equal(ltp.bid, undefined);
  assert.equal(parsePacket(Buffer.alloc(10)), null);
  assert.equal(parsePacket(packet({ ltp: 0 })), null);
});

test("aggregates 1-minute candles into clock-aligned 5-minute candles", () => {
  const t0 = istToMs("2026-11-16", "10:00");
  const ones = Array.from({ length: 10 }, (_, i) => ({ time: t0 + i * 60000, open: 100 + i, high: 101 + i, low: 99 + i, close: 100.5 + i, volume: 1 }));
  const fives = aggregate(ones, 5);
  assert.equal(fives.length, 2);
  assert.deepEqual(fives[0], { time: t0, open: 100, high: 105, low: 99, close: 104.5, volume: 5 });
  assert.equal(istClock(fives[1].time), "10:05");
});

test("candle builder closes candles on time and computes volume from cumulative volume", () => {
  const closed = [], t0 = istToMs("2026-11-16", "10:00");
  const b = new CandleBuilder(5, { onClose: c => closed.push(c) });
  b.tick(100, t0 + 1000, 1000); b.tick(103, t0 + 60000, 1010); b.tick(98, t0 + 120000, 1030);
  assert.equal(closed.length, 0);
  b.flush(t0 + 5 * 60000);
  assert.equal(closed.length, 1);
  assert.deepEqual(closed[0], { time: t0, open: 100, high: 103, low: 98, close: 98, volume: 30 });
  b.tick(99, t0 + 5 * 60000 + 500, 1040);
  assert.equal(b.all().length, 2);
});

test("indicators: EMA, RSI and ATR behave as expected", () => {
  const up = Array.from({ length: 30 }, (_, i) => 100 + i);
  const e = ema(up, 5);
  assert.equal(e[3], null); assert.equal(e[4], 102); assert.ok(e[29] < 129 && e[29] > 125);
  assert.equal(rsi(up, 14)[29], 100);
  const zig = Array.from({ length: 30 }, (_, i) => (i % 2 ? 101 : 100));
  assert.ok(Math.abs(rsi(zig, 14)[29] - 50) < 5);
  const candles = up.map(c => ({ open: c, high: c + 2, low: c - 2, close: c }));
  assert.ok(Math.abs(atr(candles, 14)[29] - 4) < 1e-9);
});

test("time helpers and SmartAPI timestamps use IST", () => {
  assert.equal(parseExpiry("19NOV2026"), "2026-11-19");
  assert.equal(parseExpiry("bad"), null);
  const ms = parseFeedTime("16-Nov-2026 14:05:31");
  assert.equal(istDay(ms), "2026-11-16"); assert.equal(istClock(ms), "14:05");
  assert.equal(parseFeedTime("garbage"), null);
});

const masterRows = [
  { exch_seg: "MCX", name: "SILVERM", symbol: "SILVERM27NOV26FUT", token: "100", expiry: "27NOV2026", lotsize: "5", tick_size: "100.000000", instrumenttype: "FUTCOM", strike: "-1.000000" },
  { exch_seg: "MCX", name: "SILVERM", symbol: "SILVERM26FEB27FUT", token: "101", expiry: "26FEB2027", lotsize: "5", tick_size: "100.000000", instrumenttype: "FUTCOM", strike: "-1.000000" },
  ...[214000, 215000, 216000, 217000, 218000].flatMap((k, i) => ["CE", "PE"].map((t, j) => ({ exch_seg: "MCX", name: "SILVERM", symbol: `SILVERM24NOV26${k}${t}`, token: String(200 + i * 2 + j), expiry: "24NOV2026", lotsize: "5", tick_size: "50.000000", instrumenttype: "OPTFUT", strike: `${k * 100}.000000` }))),
  { exch_seg: "MCX", name: "SILVERM", symbol: "SILVERM16NOV26216000CE", token: "300", expiry: "16NOV2026", lotsize: "5", tick_size: "50.000000", instrumenttype: "OPTFUT", strike: "21600000.000000" },
  { exch_seg: "MCX", name: "SILVER", symbol: "SILVER04DEC26FUT", token: "400", expiry: "04DEC2026", lotsize: "30", tick_size: "100", instrumenttype: "FUTCOM", strike: "-1" },
];

test("selects the nearest non-expiring option chain and the future it settles into", () => {
  const sel = selectContracts(masterRows, PRODUCTS.SILVERM, "2026-11-16");
  assert.equal(sel.optionExpiry, "2026-11-24"); // expiry-day chain (16 Nov) skipped
  assert.equal(sel.underlying.symbol, "SILVERM27NOV26FUT"); assert.equal(sel.underlying.exch, "MCX"); assert.equal(sel.multiplier, 5);
  assert.equal(selectContracts(masterRows, PRODUCTS.SILVERM, "2026-11-16", { skipExpiryDay: false }).optionExpiry, "2026-11-16");
  assert.equal(sel.chain.length, 10);
  assert.equal(sel.chain[0].strike, 214000); assert.equal(sel.chain[0].tickSize, 0.5); assert.equal(sel.underlying.tickSize, 1);
  assert.equal(pickOption(sel.chain, 216300, "BUY").symbol, "SILVERM24NOV26216000CE");
  assert.equal(pickOption(sel.chain, 216300, "SELL").symbol, "SILVERM24NOV26216000PE");
  assert.equal(pickOption(sel.chain, 216300, "BUY", "ITM1").strike, 215000);
  assert.equal(pickOption(sel.chain, 216300, "SELL", "ITM1").strike, 217000);
  assert.equal(pickOption(sel.chain, 216300, "BUY", "OTM1").strike, 217000);
  assert.equal(nearbyOptions(sel.chain, 216300, 1).length, 6);
  assert.equal(selectContracts(masterRows, PRODUCTS.CRUDEOILM, "2026-11-16").underlying, null);
});

// Index rows as they appear in Angel One's instrument list (strike and tick in paise).
const indexRows = [
  { exch_seg: "NSE", name: "NIFTY", symbol: "Nifty 50", token: "99926000", expiry: "", lotsize: "1", tick_size: "0.000000", instrumenttype: "AMXIDX", strike: "0.000000" },
  ...[25300, 25350, 25400, 25450].flatMap((k, i) => ["CE", "PE"].map((t, j) => ({ exch_seg: "NFO", name: "NIFTY", symbol: `NIFTY24NOV26${k}${t}`, token: String(40000 + i * 2 + j), expiry: "24NOV2026", lotsize: "65", tick_size: "5.000000", instrumenttype: "OPTIDX", strike: `${k * 100}.000000` }))),
  { exch_seg: "NFO", name: "NIFTY", symbol: "NIFTY17NOV2625400CE", token: "39999", expiry: "17NOV2026", lotsize: "65", tick_size: "5.000000", instrumenttype: "OPTIDX", strike: "2540000.000000" },
  { exch_seg: "NFO", name: "NIFTY", symbol: "NIFTY24NOV26FUT", token: "38888", expiry: "24NOV2026", lotsize: "65", tick_size: "10.000000", instrumenttype: "FUTIDX", strike: "-1" },
  { exch_seg: "BFO", name: "SENSEX", symbol: "SENSEX19NOV2682300CE", token: "1100", expiry: "19NOV2026", lotsize: "20", tick_size: "5.000000", instrumenttype: "OPTIDX", strike: "8230000.000000" },
  { exch_seg: "BFO", name: "SENSEX", symbol: "SENSEX19NOV2682300PE", token: "1101", expiry: "19NOV2026", lotsize: "20", tick_size: "5.000000", instrumenttype: "OPTIDX", strike: "8230000.000000" },
];

test("index products: spot index as the chart, weekly OPTIDX chain, lot size from the contracts", () => {
  const n = selectContracts(indexRows, PRODUCTS.NIFTY, "2026-11-17"); // Tuesday = Nifty weekly expiry day
  assert.deepEqual([n.underlying.exch, n.underlying.token, n.underlying.symbol], ["NSE", "99926000", "Nifty 50"]);
  assert.equal(n.optionExpiry, "2026-11-24"); // today's expiry skipped by default
  assert.equal(n.chain.length, 8); assert.equal(n.multiplier, 65);
  assert.equal(n.chain[0].exch, "NFO"); assert.equal(n.chain[0].tickSize, 0.05); assert.equal(n.chain[0].strike, 25300);
  assert.equal(pickOption(n.chain, 25391.4, "BUY").symbol, "NIFTY24NOV2625400CE");
  assert.equal(pickOption(n.chain, 25391.4, "SELL").symbol, "NIFTY24NOV2625400PE");
  // Sensex options live on BFO; the spot token falls back to the known BSE index token when the row is missing.
  const sx = selectContracts(indexRows, PRODUCTS.SENSEX, "2026-11-17");
  assert.deepEqual([sx.underlying.exch, sx.underlying.token], ["BSE", "99919000"]);
  assert.equal(sx.chain[0].exch, "BFO"); assert.equal(sx.multiplier, 20);
});

test("trade plan estimates option stop/target from futures levels and warns without blocking", () => {
  const cfg = { ...readConfig({}).risk, riskReward: 2 };
  const entry = { side: "BUY", price: 216000, stop: 215000, target: 218000 };
  const option = { symbol: "SILVERM24NOV26216000CE", token: "204", strike: 216000, type: "CE", tickSize: 0.5 };
  const plan = planTrade({ product: PRODUCTS.SILVERM, entry, risk: cfg, option, premium: 4800 });
  assert.equal(plan.action, "BUY CE"); assert.equal(plan.premiumStop, 4300); assert.equal(plan.premiumTarget, 5800);
  assert.equal(plan.outlay, 24000); assert.equal(plan.estLoss, 2500 + cfg.costPerTrade);
  assert.ok(plan.warnings.some(w => w.includes("per-trade limit")));
  const fut = planTrade({ product: PRODUCTS.CRUDEOILM, entry: { side: "SELL", price: 9200, stop: 9240, target: 9120 }, risk: cfg, day: { pnl: -1600, trades: 1 } });
  assert.equal(fut.action, "SELL FUT"); assert.equal(fut.estLoss, 400 + cfg.costPerTrade); assert.equal(fut.estProfit, 800 - cfg.costPerTrade);
  assert.ok(fut.warnings.some(w => w.includes("Daily loss limit")));
  // Index option: P&L per point = lot size from the contract.
  const nifty = planTrade({ product: PRODUCTS.NIFTY, multiplier: 65, entry: { side: "BUY", price: 25400, stop: 25370, target: 25460 }, risk: cfg,
    option: { symbol: "NIFTY24NOV2625400CE", token: "40004", exch: "NFO", strike: 25400, type: "CE", tickSize: 0.05 }, premium: 120.35 });
  assert.equal(nifty.lotSize, 65); assert.equal(nifty.premiumStop, 105.35); assert.equal(nifty.premiumTarget, 150.35);
  assert.equal(nifty.outlay, 7822.75); assert.equal(nifty.estLoss, 975 + cfg.costPerTrade); assert.equal(nifty.exch, "NFO");
  const noPremium = planTrade({ product: PRODUCTS.SILVERM, entry, risk: cfg, option });
  assert.ok(noPremium.warnings[0].includes("premium not received"));
});

test("per-instrument settings from .env (e.g. SENSEX_TIMEFRAME) override the general ones", () => {
  const env = { SENSEX_TIMEFRAME: "3", SENSEX_ATR_STOP: "2", SENSEX_RISK_REWARD: "3", SENSEX_TRAIL_ATR: "0", SENSEX_BREAKEVEN_COVER_COSTS: "true" };
  assert.deepEqual(productOverrides(env, "SENSEX"), { timeframe: 3, atrStop: 2, riskReward: 3, trailAtr: 0, breakevenCoverCosts: true });
  const c = readConfig(env);
  assert.deepEqual(c.productStrategy.NIFTY, {});
  assert.equal(c.productStrategy.SENSEX.timeframe, 3);
  assert.equal(c.strategy.timeframe, 5);
});

test("money rules follow your live Angel One balance (CAPITAL=auto, percent limits)", async () => {

  const auto = readConfig({});
  assert.equal(auto.risk.capital, 31000); assert.equal(auto.risk.maxLossPerTrade, 620); assert.equal(auto.risk.dailyLossLimit, 1550);
  const live = resolveRisk(auto.riskRules, 48250);
  assert.deepEqual([live.capital, live.maxLossPerTrade, live.dailyLossLimit, live.capitalSource], [48250, 965, 2413, "angel"]);
  const fixed = readConfig({ CAPITAL: "31000", MAX_LOSS_PER_TRADE: "620", DAILY_LOSS_LIMIT: "1500" });
  const still = resolveRisk(fixed.riskRules, 48250); // a fixed CAPITAL ignores the live balance
  assert.deepEqual([still.capital, still.maxLossPerTrade, still.dailyLossLimit, still.capitalSource], [31000, 620, 1500, "settings"]);
  const plan = planTrade({ product: PRODUCTS.SILVERM, entry: { side: "BUY", price: 157000, stop: 156500, target: 158000 }, risk: { ...live, riskReward: 2 },
    option: { symbol: "S", token: "1", exch: "MCX", strike: 157000, type: "CE", tickSize: 0.5, expiry: "2026-12-28" }, premium: 9800 });
  assert.equal(plan.verdict, "SKIP"); assert.match(plan.skip[0], /One lot costs ₹49,000 — more than ₹24,125 \(the most your rule lets one trade use out of the ₹48,250 in your account\)/);
});

test("lot sizing: as many lots as your loss limit and half your money allow (max 5)", () => {
  const rules = readConfig({}).riskRules, nifty = { symbol: "N", token: "1", exch: "NFO", strike: 26200, type: "CE", tickSize: 0.05, expiry: "2026-12-08" };
  const entry = { side: "BUY", price: 26200, stop: 26180, target: 26240 }; // 20-point stop → premium stop ≈ 10 lower
  const size = capital => planTrade({ product: PRODUCTS.NIFTY, multiplier: 65, entry, risk: { ...resolveRisk(rules, capital), riskReward: 2 }, option: nifty, premium: 120 });
  // ₹31,000: loss limit ₹620 → (620-60)/650 = 0 by risk → 1 lot, careful; money allows 1 (15,500 / 7,800)
  let p = size(31000); assert.deepEqual([p.lots, p.qty, p.verdict, p.sizing.byRisk, p.sizing.byMoney], [1, 65, "CAREFUL", 0, 1]);
  // ₹1,00,000: risk (2000-60)/650 = 2, money 50,000/7,800 = 6 → 2 lots
  p = size(100000); assert.deepEqual([p.lots, p.qty, p.outlay, p.estLoss, p.verdict], [2, 130, 15600, 1360, "BUY"]);
  // ₹10,00,000: capped at MAX_LOTS 5
  p = size(1000000); assert.equal(p.lots, 5);
  const msg = entryMessage({ label: "Nifty 50", side: "BUY", plan: size(100000) });
  assert.match(msg, /Amount: 2 lots \(130 qty\)/); assert.match(msg, /total ≈ ₹15,600/); assert.match(msg, /Sized for your ₹1,00,000 in Angel One: max loss about ₹1,360/);
});
