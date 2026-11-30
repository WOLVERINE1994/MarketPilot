import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import path from "node:path";
import { loadEnv, readConfig, PRODUCTS } from "./config.js";
import { SmartApiClient } from "./smartapi.js";
import { selectContracts, parseInstruments } from "./contracts.js";
import { backtest, applyDailyRules, stats as summarize } from "./backtest.js";
import { istDay, istClock } from "./time.js";
import { aggregate } from "./candles.js";

// Usage:
//   npm run backtest -- --product CRUDEOILM --days 60
//   npm run backtest -- --product NIFTY --days 120
//   npm run backtest -- --product SILVERM --csv my-1min-data.csv
//   npm run backtest -- --product SENSEX --csv sensex.csv --lot 20
//   npm run backtest -- --product NIFTY --days 120 --timeframe 15 --atr-stop 1.2 --rr 2.5   (compare settings)
// CSV columns: time,open,high,low,close[,volume]  (time as ISO or "YYYY-MM-DD HH:MM" IST)
const argv = process.argv.slice(2);
const opt = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
loadEnv();
const config = readConfig();
const productKey = (opt("product") || "CRUDEOILM").toUpperCase();
const product = PRODUCTS[productKey];
if (!product) { console.error(`Unknown product ${productKey}. Use one of: ${Object.keys(PRODUCTS).join(", ")}`); process.exit(1); }
let lotSize = Number(opt("lot")) || product.multiplier || null; // index lot size comes from the option contracts (or --lot)
const mode = (opt("mode") || (productKey === "CRUDEOILM" ? config.crudeTrade : "OPTIONS")).toUpperCase();

function readCsv(file) {
  return readFileSync(file, "utf8").split(/\r?\n/).slice(1).filter(Boolean).map(line => {
    const [t, o, h, l, c, v] = line.split(",").map(s => s.trim().replace(/^"|"$/g, ""));
    const time = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(t) ? Date.parse(`${t.replace(" ", "T").slice(0, 16)}:00+05:30`) : Date.parse(t);
    return { time, open: +o, high: +h, low: +l, close: +c, volume: +v || 0 };
  }).filter(c => Number.isFinite(c.time) && c.close > 0).sort((a, b) => a.time - b.time);
}

async function fromAngel(days) {
  const client = new SmartApiClient(config.angel, { dataDir: config.dataDir, askTotp: async () => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { return (await rl.question("Angel One TOTP code: ")).trim(); } finally { rl.close(); }
  } });
  await client.login();
  const rows = await client.instruments([productKey]);
  const today = istDay(Date.now());
  const sel = selectContracts(rows, product, today, { skipExpiryDay: config.skipExpiryDay });
  lotSize = Number(opt("lot")) || sel.multiplier || lotSize;
  const to = Date.now(), from = to - days * 86400000;
  if (product.kind === "INDEX") {
    if (!sel.underlying) throw new Error(`${product.label} index not found`);
    console.log(`Downloading ${product.label} index 1-minute candles…`);
    return client.candles(sel.underlying, from, to);
  }
  // MCX: use the two nearest futures contracts and keep, for each minute, the nearer one's data.
  const { futures } = parseInstruments(rows, product);
  const contracts = futures.filter(f => f.expiry >= today).slice(0, 2);
  const seen = new Map();
  for (const f of contracts.reverse()) {
    console.log(`Downloading ${f.symbol} 1-minute candles…`);
    for (const c of await client.candles(f, from, to)) seen.set(c.time, c);
  }
  return [...seen.values()].sort((a, b) => a.time - b.time);
}

const days = Number(opt("days") || 60);
const candles = opt("csv") ? readCsv(opt("csv")) : await fromAngel(days);
if (!candles.length) { console.error("No candles to test."); process.exit(1); }
if (!lotSize) lotSize = Number(opt("lot")) || null;
if (!lotSize) { console.error(`Lot size unknown for ${product.label}; pass --lot <qty> (e.g. --lot 65 for Nifty).`); process.exit(1); }
// Optional overrides to compare settings without editing .env, e.g. --timeframe 15 --atr-stop 1.2 --rr 2.5
const overrides = {};
if (opt("timeframe")) overrides.timeframe = Math.max(1, Math.round(Number(opt("timeframe"))));
if (opt("atr-stop")) overrides.atrStop = Number(opt("atr-stop"));
if (opt("rr")) overrides.riskReward = Number(opt("rr"));
const strategy = { ...config.strategy, ...(product.kind === "INDEX" ? config.indexSession : {}), ...overrides };
const { trades, stats } = backtest(candles, { strategy, risk: config.risk, product: { ...product, multiplier: lotSize }, mode });
const { taken, skipped } = applyDailyRules(trades, config.risk);
const ruled = summarize(taken, aggregate(candles, strategy.timeframe));
const money = n => (n == null ? "—" : `${n < 0 ? "-" : ""}₹${Math.abs(n).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`);
const pct = n => (config.risk.capital ? ` (${Math.round((n / config.risk.capital) * 100)}% of capital)` : "");
const block = (title, st) => {
  console.log(`\n--- ${title} ---`);
  console.log(`Trades ${st.trades} | Win rate ${st.winRate ?? "—"}% | Net ${money(st.net)} after ₹${config.risk.costPerTrade}/trade costs`);
  console.log(`Avg win ${money(st.avgWin)} | Avg loss ${money(st.avgLoss)} | Profit factor ${st.profitFactor ?? "—"} | Per trade ${money(st.expectancy)}`);
  console.log(`Max drawdown ${money(st.maxDrawdown)}${pct(st.maxDrawdown)} | Worst losing streak ${st.worstLosingStreak} | Green days ${st.greenDays}/${st.daysWithTrades} | Best day ${money(st.bestDay)} | Worst day ${money(st.worstDay)}`);
};
console.log(`\n=== Backtest: ${product.label} · ${mode} · lot ${lotSize} · ${strategy.timeframe}m candles · stop ${strategy.atrStop}×ATR · target ${strategy.riskReward}R · ${istDay(candles[0].time)} → ${istDay(candles.at(-1).time)} ===`);
block("Every signal", stats);
block(`Following your daily rules (stop after -₹${config.risk.dailyLossLimit} or ${config.risk.maxTradesPerDay} trades a day; ${skipped.length} signals skipped)`, ruled);
if (mode === "OPTIONS") console.log("Note: option results are estimated from futures moves × delta 0.5 and ignore time decay — expect real results to be somewhat worse.");
console.log("Past results do not guarantee future results.\n");
mkdirSync(config.dataDir, { recursive: true });
const out = path.join(config.dataDir, `backtest-${productKey}.csv`);
writeFileSync(out, ["date,entry,exit,side,entry_price,exit_price,points,pnl,reason", ...trades.map(t => [istDay(t.entryTime), istClock(t.entryTime), istClock(t.exitTime), t.side, t.entry, t.exit.toFixed(2), t.points.toFixed(2), t.pnl, `"${t.reason}"`].join(","))].join("\n"));
console.log(`Trade list saved to ${out}`);
