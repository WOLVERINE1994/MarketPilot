import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import path from "node:path";
import { loadEnv, readConfig, PRODUCTS } from "./config.js";
import { SmartApiClient } from "./smartapi.js";
import { selectContracts, parseInstruments } from "./contracts.js";
import { backtest, applyDailyRules, stats as summarize, optimize, defaultGrid } from "./backtest.js";
import { istDay, istClock } from "./time.js";
import { aggregate } from "./candles.js";
import { breadthHistory, applyMoodFilter } from "./mood.js";
import { applyShield } from "./shield.js";

// Usage:
//   npm run backtest -- --product CRUDEOILM --days 60
//   npm run backtest -- --product NIFTY --days 120
//   npm run backtest -- --product SILVERM --csv my-1min-data.csv
//   npm run backtest -- --product SENSEX --csv sensex.csv --lot 20
//   npm run backtest -- --product NIFTY --days 120 --timeframe 15 --atr-stop 1.2 --rr 2.5   (compare settings)
//   npm run backtest -- --product NIFTY --days 120 --compare   (breakeven+costs / trailing / pullback, side by side)
//   npm run backtest -- --product SENSEX --days 120 --optimize   (search ~70 settings, learn/check split)
//   npm run backtest -- --product NIFTY --days 120 --mood   (does the Market Mood filter help?)
//   flags: --cover-costs  --trail 1  --pullback  --entry-end 13:30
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
  // Reuse today's download (saves time and avoids Angel One's access-rate limit on repeat runs).
  const cacheFile = path.join(config.dataDir, `history-${productKey}-${days}d.json`);
  try {
    const cached = JSON.parse(readFileSync(cacheFile, "utf8"));
    if (cached.day === istDay(Date.now()) && cached.candles?.length) {
      lotSize = Number(opt("lot")) || cached.lotSize || lotSize;
      console.log(`Using today's saved ${product.label} candles (${cached.candles.length}).`);
      return cached.candles;
    }
  } catch { /* no cache yet */ }
  const candles = await downloadFromAngel(days);
  mkdirSync(config.dataDir, { recursive: true });
  writeFileSync(cacheFile, JSON.stringify({ day: istDay(Date.now()), lotSize, candles }));
  return candles;
}

let clientPromise = null;
function angel() {
  clientPromise ??= (async () => {
    const client = new SmartApiClient(config.angel, { dataDir: config.dataDir, askTotp: async () => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try { return (await rl.question("Angel One TOTP code: ")).trim(); } finally { rl.close(); }
    } });
    await client.login();
    return client;
  })();
  return clientPromise;
}

/**
 * Market breadth for past days (every F&O stock's 15-minute candles), saved as it loads so an
 * interrupted run continues where it stopped, and reused for the rest of the day.
 */
async function loadBreadth(days) {
  const file = path.join(config.dataDir, `breadth-${days}d.json`), today = istDay(Date.now());
  let saved = { day: today, done: {} };
  try { const s = JSON.parse(readFileSync(file, "utf8")); if (s.day === today) saved = s; } catch { /* first run */ }
  const client = await angel();
  const universe = await client.fnoUniverse();
  const todo = universe.filter(u => !saved.done[u.name]);
  if (todo.length) console.log(`Loading market breadth for ${universe.length} F&O stocks (${todo.length} to go; about ${Math.ceil(todo.length * 3.2 / 60)} min the first time, then saved for today)…`);
  const to = Date.now(), from = to - (days + 3) * 86400000;
  let n = 0;
  for (const u of todo) {
    try { saved.done[u.name] = (await client.candles(u.eq, from, to, "FIFTEEN_MINUTE")).map(c => ({ time: c.time, close: c.close })); }
    catch (e) { saved.done[u.name] = []; console.log(`  (skipped ${u.name}: ${e.message})`); }
    if (++n % 10 === 0 || n === todo.length) {
      process.stdout.write(`  ${universe.length - todo.length + n}/${universe.length} stocks\r`);
      mkdirSync(config.dataDir, { recursive: true }); writeFileSync(file, JSON.stringify(saved));
    }
  }
  if (todo.length) console.log("");
  return breadthHistory(Object.values(saved.done).filter(a => a.length));
}

async function downloadFromAngel(days) {
  const client = await angel();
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
if (opt("trail")) overrides.trailAtr = Number(opt("trail"));
if (/^\d{2}:\d{2}$/.test(opt("entry-end") ?? "")) overrides.entryEnd = opt("entry-end"); // e.g. --entry-end 13:30
if (argv.includes("--cover-costs")) overrides.breakevenCoverCosts = true;
if (argv.includes("--pullback")) overrides.pullbackEntries = true;
const strategy = { ...config.strategy, ...(product.kind === "INDEX" ? config.indexSession : {}), ...config.productStrategy[productKey], ...overrides };
const money = n => (n == null ? "—" : `${n < 0 ? "-" : ""}₹${Math.abs(n).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`);

if (argv.includes("--optimize")) {
  console.log(`\nTrying ${defaultGrid().length} combinations of settings for ${product.label}… (1–3 minutes)`);
  // Worst acceptable dip: 40% of capital (a ₹31k account shouldn't risk falling to ₹18k).
  const ddLimit = Math.round(config.risk.capital * (Number(opt("max-dip")) || 0.4));
  console.log(`Only settings whose worst dip stayed under ${money(ddLimit)} (${Math.round((ddLimit / config.risk.capital) * 100)}% of your capital) are recommended.`);
  const { rows, splitDay, firstDay, lastDay } = optimize(candles, { base: strategy, risk: config.risk, product: { ...product, multiplier: lotSize }, mode, grid: defaultGrid(), maxDrawdown: ddLimit });
  const current = optimize(candles, { base: strategy, risk: config.risk, product: { ...product, multiplier: lotSize }, mode, grid: [{}] }).rows[0];
  const label = st => `${st.timeframe}m, stop ${st.atrStop}×ATR, ${st.riskReward >= 10 ? "no target" : `target ${st.riskReward}R`}${st.trailAtr ? `, trail ${st.trailAtr}` : ""}${st.orbEntries ? (st.orbConfirm ? ", +ORB x2" : ", +ORB") : ""}`;
  const line = (name, r) => console.log(`${name.padEnd(44)} ${money(r.learn.net).padStart(9)} ${money(r.check.net).padStart(9)} ${money(r.all.net).padStart(9)} ${String(r.all.trades).padStart(6)} ${String(r.all.winRate ?? "—").padStart(6)} ${money(r.all.maxDrawdown).padStart(9)} ${String(r.all.worstLosingStreak).padStart(6)}`);
  console.log(`\nLearn period ${firstDay} → before ${splitDay} · Check period ${splitDay} → ${lastDay} (the check period was not used to choose)`);
  console.log(`${"Settings".padEnd(44)} ${"Learn".padStart(9)} ${"Check".padStart(9)} ${"Total".padStart(9)} ${"Trades".padStart(6)} ${"Win%".padStart(6)} ${"MaxDD".padStart(9)} ${"Streak".padStart(6)}`);
  line("Your current settings", current);
  const good = rows.filter(r => r.qualifies);
  for (const r of good.slice(0, 5)) line(label(r.settings), r);
  if (!good.length) {
    console.log("\n❌ No combination made money in BOTH periods with an acceptable dip. This strategy has no reliable edge on " + product.label + " — trade it with your own judgment and keep its signals as a heads-up only.");
  } else {
    const best = good[0].settings;
    console.log(`\n✅ Best that made money in both periods: ${label(best)}.`);
    console.log(`To use it for ${product.label} only, add these lines to your .env and restart MarketPilot:`);
    console.log(`  ${productKey}_TIMEFRAME=${best.timeframe}\n  ${productKey}_ATR_STOP=${best.atrStop}\n  ${productKey}_RISK_REWARD=${best.riskReward}\n  ${productKey}_TRAIL_ATR=${best.trailAtr}\n  ${productKey}_ORB_ENTRIES=${best.orbEntries}\n  ${productKey}_ORB_CONFIRM=${best.orbConfirm}\n  ${productKey}_BREAKEVEN_COVER_COSTS=true`);
    console.log("(+ORB = morning breakout entries, +ORB x2 = with 2-candle confirmation; 'no target' = exit only by the trailing stop)");
    console.log("Option results are estimates (no time decay); real results are usually somewhat lower.");
  }
  console.log("Past results do not guarantee future results.");
  process.exit(0);
}
const { trades, stats } = backtest(candles, { strategy, risk: config.risk, product: { ...product, multiplier: lotSize }, mode });
const { taken, skipped } = applyDailyRules(trades, config.risk);
const ruled = summarize(taken, aggregate(candles, strategy.timeframe));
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
{
  const sh = applyShield(taken, { capital: config.risk.capital, rules: { ...config.shield, on: true }, productKey: product.key, kind: product.kind });
  const shielded = summarize(sh.taken, aggregate(candles, strategy.timeframe));
  block(`With Safety Shield (stop after ${config.shield.lossesInRow} losses in a row, ${config.shield.weeklyLossPct}% weekly limit, profit protection, auto-pause, news times; ${sh.skipped.length} more signals skipped)`, shielded);
  const keep = ruled.net > 0 ? Math.round((shielded.net / ruled.net) * 100) : null;
  console.log(`\nSafety Shield: worst dip ${money(ruled.maxDrawdown)} → ${money(shielded.maxDrawdown)}, worst day ${money(ruled.worstDay)} → ${money(shielded.worstDay)}, net ${money(ruled.net)} → ${money(shielded.net)}${keep !== null ? ` (keeps ${keep}% of the profit)` : ""}.`);
  if (!sh.skipped.length) console.log("The shield didn't need to step in on this data. Keep it on: it is there for the bad weeks.");
  else if (shielded.net >= ruled.net && shielded.maxDrawdown <= ruled.maxDrawdown) console.log("✅ The shield made more money AND smaller dips here. Keep SAFETY_SHIELD on.");
  else if (shielded.maxDrawdown < ruled.maxDrawdown && (keep ?? 0) >= 70) console.log("✅ The shield cut the dips and kept most of the profit. Keep SAFETY_SHIELD on.");
  else if (shielded.net < ruled.net * 0.7 && ruled.net > 0) console.log("⚠️ The shield cost a lot of profit here. Send me this screen and I'll tune it for this instrument.");
  else console.log("The shield made little difference here. Keep it on: it is there for the bad weeks.");
}
if (mode === "OPTIONS") console.log("Note: option results are estimated from futures moves × delta 0.5 and ignore time decay — expect real results to be somewhat worse.");
if (argv.includes("--compare")) {
  // Same data, same daily rules: switch each improvement on, one at a time and all together.
  const base = { ...strategy, breakevenCoverCosts: false, trailAtr: 0, pullbackEntries: false };
  const variants = [
    ["Current settings", base],
    ["+ breakeven covers costs", { ...base, breakevenCoverCosts: true }],
    ["+ trailing stop 1×ATR", { ...base, breakevenCoverCosts: true, trailAtr: 1 }],
    ["+ pullback entries", { ...base, pullbackEntries: true }],
    ["All three", { ...base, breakevenCoverCosts: true, trailAtr: 1, pullbackEntries: true }],
  ];
  console.log("\n=== Compare (following your daily rules) ===");
  console.log("Setting                     Trades  Win%   Net        PF    MaxDD      Worst streak");
  for (const [name, st] of variants) {
    const r = backtest(candles, { strategy: st, risk: config.risk, product: { ...product, multiplier: lotSize }, mode });
    const x = summarize(applyDailyRules(r.trades, config.risk).taken, []);
    console.log(`${name.padEnd(28)}${String(x.trades).padStart(6)}  ${String(x.winRate ?? "—").padStart(5)}  ${money(x.net).padStart(9)}  ${String(x.profitFactor ?? "—").padStart(5)}  ${money(x.maxDrawdown).padStart(9)}  ${String(x.worstLosingStreak).padStart(6)}`);
  }
  console.log("Pick a change only if it improves Net AND doesn't worsen MaxDD much. Then set it in .env:");
  console.log("  BREAKEVEN_COVER_COSTS=true   TRAIL_ATR=1   PULLBACK_ENTRIES=true");
}
if (argv.includes("--mood")) {
  if (product.kind !== "INDEX") { console.log("The mood filter is for index alerts (Nifty, Sensex…)."); process.exit(0); }
  if (opt("csv")) { console.log("--mood needs Angel One data (not --csv)."); process.exit(0); }
  const history = await loadBreadth(days);
  const run = thr => {
    const { kept, skipped: moodSkipped } = thr === null ? { kept: trades, skipped: [] } : applyMoodFilter(trades, history, thr);
    return { st: summarize(applyDailyRules(kept, config.risk).taken), moodSkipped: moodSkipped.length };
  };
  const base = run(null);
  console.log(`\n=== Market mood filter (following your daily rules) ===`);
  console.log("Setting                         Trades  Win%   Net        MaxDD     Streak  Alerts skipped by mood");
  const line = (name, r) => console.log(`${name.padEnd(32)}${String(r.st.trades).padStart(6)}  ${String(r.st.winRate ?? "—").padStart(5)}  ${money(r.st.net).padStart(9)}  ${money(r.st.maxDrawdown).padStart(9)}  ${String(r.st.worstLosingStreak).padStart(5)}  ${r.moodSkipped}`);
  line("Without mood filter", base);
  let best = null;
  for (const thr of [10, 20, 30]) {
    const r = run(thr);
    line(`With mood filter (strength ${thr})`, r);
    if (r.st.net > base.st.net && r.st.maxDrawdown <= base.st.maxDrawdown * 1.1 && (!best || r.st.net > best.r.st.net)) best = { thr, r };
  }
  if (best) console.log(`\n✅ The mood filter helped. Add to .env and restart:\n  MOOD_FILTER=true\n  MOOD_THRESHOLD=${best.thr}`);
  else console.log("\n❌ The mood filter did not improve results here. Keep MOOD_FILTER off (the mood still shows on the dashboard).");
}
console.log("Past results do not guarantee future results.\n");
mkdirSync(config.dataDir, { recursive: true });
const out = path.join(config.dataDir, `backtest-${productKey}.csv`);
writeFileSync(out, ["date,entry,exit,side,entry_price,exit_price,points,pnl,reason", ...trades.map(t => [istDay(t.entryTime), istClock(t.entryTime), istClock(t.exitTime), t.side, t.entry, t.exit.toFixed(2), t.points.toFixed(2), t.pnl, `"${t.reason}"`].join(","))].join("\n"));
console.log(`Trade list saved to ${out}`);
