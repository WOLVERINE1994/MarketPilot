import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Desk } from "../src/desk.js";
import { Journal } from "../src/journal.js";
import { Notifier } from "../src/notify.js";
import { readConfig } from "../src/config.js";
import { startServer } from "../src/server.js";
import { SmartApiClient } from "../src/smartapi.js";
import { DemoFeed } from "../src/feeds.js";
import { istToMs, istDay } from "../src/time.js";

const T0 = istToMs("2026-11-16", "09:15"), FIVE = 300000;
function closes() {
  const out = []; let p = 100;
  for (let i = 0; i < 60; i++) out.push(p += (i % 2 ? 0.2 : -0.2));
  for (let i = 0; i < 10; i++) out.push(p -= 0.35);
  for (let i = 0; i < 25; i++) out.push(p += (i % 3 === 2 ? -0.5 : 0.9));
  return out;
}
const rows = [
  { exch_seg: "MCX", name: "CRUDEOILM", symbol: "CRUDEOILM18DEC26FUT", token: "1", expiry: "18DEC2026", lotsize: "10", tick_size: "100", instrumenttype: "FUTCOM", strike: "-1" },
  ...[99, 100, 101, 102].flatMap((k, i) => ["CE", "PE"].map((t, j) => ({ exch_seg: "MCX", name: "CRUDEOILM", symbol: `CRUDEOILM16DEC26${k}${t}`, token: String(10 + i * 2 + j), expiry: "16DEC2026", lotsize: "10", tick_size: "10", instrumenttype: "OPTFUT", strike: String(k * 100) }))),
];

class FakeFeed {
  constructor(history) { this.t = 0; this.history1m = history; this.premiums = new Map(); this.subs = new Set(); }
  now() { return this.t; }
  async contracts() { return rows; }
  async history() { return this.history1m; }
  subscribe(tokens) { tokens.forEach(t => this.subs.add(t)); }
  async quotes(insts) { return new Map(insts.map(i => `${i.exch}|${i.token}`).filter(k => this.premiums.has(k)).map(k => [k, { key: k, ...this.premiums.get(k), time: this.t }])); }
}

const niftyRows = [
  { exch_seg: "NSE", name: "NIFTY", symbol: "Nifty 50", token: "99926000", expiry: "", lotsize: "1", tick_size: "0", instrumenttype: "AMXIDX", strike: "0" },
  ...[99, 100, 101, 102].flatMap((k, i) => ["CE", "PE"].map((t, j) => ({ exch_seg: "NFO", name: "NIFTY", symbol: `NIFTY24NOV26${k}${t}`, token: String(10 + i * 2 + j), expiry: "24NOV2026", lotsize: "65", tick_size: "5", instrumenttype: "OPTIDX", strike: String(k * 100) }))),
];

function setup(extraEnv = {}, contractRows = rows) {
  const c = closes(), entryIndex = 77; // the candle that produces the BUY (see strategy tests)
  const history = [];
  for (let i = 0; i < entryIndex; i++) for (let m = 0; m < 5; m++) history.push({ time: T0 + i * FIVE + m * 60000, open: c[i] - 0.1, high: c[i] + 0.3, low: c[i] - 0.3, close: c[i], volume: 1 });
  const feed = new FakeFeed(history);
  feed.contracts = async () => contractRows;
  feed.t = T0 + entryIndex * FIVE + 1000;
  // MAX_LOTS=1 keeps these flow tests about one lot; lot sizing has its own test.
  const config = readConfig({ PRODUCTS: "CRUDEOILM", MAX_LOTS: "1", MARKETPILOT_DATA_DIR: mkdtempSync(path.join(tmpdir(), "mp-")), ...extraEnv });
  const sent = [];
  const notifier = new Notifier({}, { log: () => {} });
  notifier.send = async text => { sent.push(text); return true; };
  const desk = new Desk(config, feed, { journal: new Journal(config.dataDir), notifier });
  return { desk, feed, sent, config, price: c[entryIndex], entryIndex };
}

test("desk turns a candle-close signal into a CE plan, alert, paper trade and priced exit", async () => {
  const { desk, feed, sent, price, entryIndex } = setup();
  await desk.start(); desk.stop();
  assert.ok(feed.subs.has("MCX|1"), "futures token subscribed");
  feed.premiums.set("MCX|14", { ltp: 0.8, bid: 0.75, ask: 0.85 }); // 101 CE (nearest strike to 100.9)
  desk.onTick({ key: "MCX|1", ltp: price, time: feed.t, volume: 100 });
  feed.t = T0 + (entryIndex + 1) * FIVE + 10;
  desk.housekeeping();
  await desk.products.get("CRUDEOILM").queue;
  assert.equal(desk.signals.length, 1);
  const sig = desk.signals[0];
  assert.equal(sig.side, "BUY"); assert.equal(sig.plan.kind, "OPTION"); assert.equal(sig.plan.action, "BUY CE");
  assert.equal(sig.plan.symbol, "CRUDEOILM16DEC26101CE"); assert.equal(sig.plan.premium, 0.85);
  // Plain-language alert: what to buy, how many, price, and when to sell.
  assert.match(sent[0], /^🟢 BUY NOW — Crude Oil Mini CALL \(CE\)/);
  assert.match(sent[0], /\(profit if Crude Oil Mini goes UP\)/);
  assert.match(sent[0], /Buy: {4}Crude Oil Mini 16 Dec 101 CE/);
  assert.match(sent[0], /Amount: 1 lot \(10 qty\)/);
  assert.match(sent[0], /Sell for profit at ₹\d/); assert.match(sent[0], /Sell for loss at {2}₹\d/);
  assert.doesNotMatch(sent[0], /EMA|RSI|ATR|SL |FUT/);
  assert.equal(desk.open.length, 1);
  // Price falls through the stop → exit, priced at the option bid.
  feed.t += 30000;
  desk.onTick({ key: "MCX|14", ltp: 0.5, bid: 0.45, ask: 0.55, time: feed.t }); // streamed option quote
  desk.onTick({ key: "MCX|1", ltp: sig.futures.stop - 0.5, time: feed.t, volume: 120 });
  await desk.products.get("CRUDEOILM").queue;
  assert.equal(desk.open.length, 0);
  const closed = desk.closed.at(-1);
  assert.equal(closed.reason, "Stop-loss hit");
  assert.equal(closed.pnl, Math.round(((0.45 - 0.85) * 10 - 60) * 100) / 100);
  assert.match(sent.at(-1), /^🔔 SELL NOW — Crude Oil Mini 16 Dec 101 CE/);
  assert.match(sent.at(-1), /Price went the wrong way — exit now to keep the loss small/);
  assert.match(sent.at(-1), /Result: -₹64 after charges/);
  // Results survive a restart through the journal.
  const again = new Journal(desk.config.dataDir);
  assert.equal(again.closedTrades().length, 1);
  assert.deepEqual(again.loadOpen(), []);
  const snap = desk.snapshot();
  assert.equal(snap.day.trades, 1); assert.equal(snap.products[0].action, "WAIT");
});

test("index desk: Nifty signal buys an NFO CE, sizes P&L by the 65 lot and squares off at the index cut-off", async () => {
  // Widen the index session so the synthetic series (which runs into the evening) can trade.
  const { desk, feed, sent, price, entryIndex } = setup({ PRODUCTS: "NIFTY", INDEX_ENTRY_END: "22:00", INDEX_SQUARE_OFF: "22:30" }, niftyRows);
  await desk.start(); desk.stop();
  assert.ok(feed.subs.has("NSE|99926000"), "spot index subscribed");
  assert.ok(feed.subs.has("NFO|14"), "nearby NFO options subscribed");
  feed.premiums.set("NFO|14", { ltp: 1.2, bid: 1.15, ask: 1.25 });
  desk.onTick({ key: "NSE|99926000", ltp: price, time: feed.t });
  feed.t = T0 + (entryIndex + 1) * FIVE + 10;
  desk.housekeeping();
  await desk.products.get("NIFTY").queue;
  const sig = desk.signals[0];
  assert.equal(sig.plan.action, "BUY CE"); assert.equal(sig.plan.symbol, "NIFTY24NOV26101CE"); assert.equal(sig.plan.lotSize, 65);
  assert.equal(sig.plan.outlay, Math.round(1.25 * 65 * 100) / 100);
  assert.match(sent[0], /^🟢 BUY NOW — Nifty CALL \(CE\)/); assert.match(sent[0], /Amount: 1 lot \(65 qty\)/);
  desk.onTick({ key: "NFO|14", ltp: 1.6, bid: 1.55, ask: 1.65, time: feed.t + 1000 });
  desk.onTick({ key: "NSE|99926000", ltp: price + 0.1, time: istToMs("2026-11-16", "22:31") });
  await desk.products.get("NIFTY").queue;
  const closed = desk.closed.at(-1);
  assert.equal(closed.reason, "Intraday square-off time");
  assert.equal(closed.pnl, Math.round(((1.55 - 1.25) * 65 - 60) * 100) / 100);
  assert.equal(desk.snapshot().products[0].session.squareOff, "22:30");
});

test("desk retries past candles in the background when they failed at startup", async () => {
  const { desk, feed } = setup();
  const real = feed.history.bind(feed);
  let fail = true;
  feed.history = async (...a) => { if (fail) throw new Error("Too many requests"); return real(...a); };
  await desk.start(); desk.stop();
  const p = desk.products.get("CRUDEOILM");
  assert.equal(p.strategy.ready, false); assert.match(p.notes[0], /retrying every 2 minutes/);
  fail = false;
  await desk.retryHistory();
  assert.equal(p.strategy.ready, true); assert.equal(p.historyFailed, false); assert.equal(p.notes.length, 0);
});

test("futures mode for crude produces a futures plan and futures P&L", async () => {
  const { desk, feed, price, entryIndex } = setup({ CRUDE_TRADE: "FUTURES" });
  await desk.start(); desk.stop();
  desk.onTick({ key: "MCX|1", ltp: price, time: feed.t });
  feed.t = T0 + (entryIndex + 1) * FIVE + 10;
  desk.housekeeping();
  await desk.products.get("CRUDEOILM").queue;
  const sig = desk.signals[0];
  assert.equal(sig.plan.action, "BUY FUT");
  assert.equal(sig.alternative.action, "BUY CE");
  feed.t += 60000;
  desk.onTick({ key: "MCX|1", ltp: sig.futures.target + 1, time: feed.t });
  await desk.products.get("CRUDEOILM").queue;
  const closed = desk.closed.at(-1);
  assert.equal(closed.reason, "Target hit");
  assert.ok(Math.abs(closed.pnl - ((sig.futures.target + 1 - price) * 10 - 60)) < 0.01);
});

test("dashboard: sign-in page, cookie session, phone-app files, JSON, SSE, CSV and wrong-password limit", async () => {
  const { desk, config } = setup();
  await desk.start(); desk.stop();
  const server = startServer(desk, { port: 0, host: "127.0.0.1", password: "s3cret-pass", dataDir: config.dataDir });
  await new Promise(r => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = pw => fetch(base + "/login", { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `password=${encodeURIComponent(pw)}` });
  try {
    const home = await fetch(base + "/", { redirect: "manual" });
    assert.equal(home.status, 303); assert.equal(home.headers.get("location"), "/login");
    assert.equal((await fetch(base + "/api/state")).status, 401);
    assert.match(await (await fetch(base + "/login")).text(), /Sign in/);
    for (const f of ["/manifest.webmanifest", "/sw.js", "/icon-192.png", "/icon-512.png", "/offline.html"]) assert.equal((await fetch(base + f)).status, 200, f);
    const manifest = await (await fetch(base + "/manifest.webmanifest")).json();
    assert.equal(manifest.display, "standalone"); assert.equal(manifest.icons.length, 2);

    const bad = await login("nope");
    assert.equal(bad.status, 401); assert.match(await bad.text(), /Wrong password/);
    const ok = await login("s3cret-pass");
    assert.equal(ok.status, 303);
    const cookie = ok.headers.get("set-cookie").split(";")[0];
    assert.match(ok.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/);
    const headers = { Cookie: cookie };
    const page = await fetch(base + "/", { headers });
    assert.equal(page.status, 200); assert.match(await page.text(), /manifest\.webmanifest/);
    const state = await (await fetch(base + "/api/state", { headers })).json();
    assert.equal(state.products[0].key, "CRUDEOILM");
    assert.match(await (await fetch(base + "/api/trades.csv", { headers })).text(), /^date,entry_time/);
    const ctrl = new AbortController();
    const sse = await fetch(base + "/api/events", { headers, signal: ctrl.signal });
    const first = new TextDecoder().decode((await sse.body.getReader().read()).value);
    assert.match(first, /^data: \{/);
    ctrl.abort();
    // Sessions survive a restart (stored hashed on disk), and sign-out ends them.
    assert.ok(!readFileSync(path.join(config.dataDir, "sessions.json"), "utf8").includes(cookie.split("=")[1]));
    await fetch(base + "/logout", { headers, redirect: "manual" });
    assert.equal((await fetch(base + "/api/state", { headers })).status, 401);
    // Brute force: after 10 wrong passwords, even the right one is refused for 15 minutes.
    for (let i = 0; i < 10; i++) await login("wrong" + i);
    assert.equal((await login("s3cret-pass")).status, 429);
  } finally { server.close(); server.closeAllConnections?.(); }
});

test("SmartAPI client logs in with TOTP, re-logs in on an expired token and parses candles", async () => {
  const calls = [];
  let logins = 0, expireOnce = true;
  const fetchImpl = async (url, opts) => {
    const body = opts?.body ? JSON.parse(opts.body) : null;
    calls.push({ url, body, headers: opts?.headers });
    const json = data => ({ ok: true, status: 200, json: async () => data });
    if (url.includes("loginByPassword")) { logins++; return json({ status: true, data: { jwtToken: `jwt${logins}`, feedToken: "feed", refreshToken: "r" } }); }
    if (url.includes("getCandleData")) {
      if (expireOnce) { expireOnce = false; return json({ status: false, errorcode: "AG8001", message: "Invalid Token" }); }
      return json({ status: true, data: [["2026-11-16T09:15:00+05:30", 9100, 9110, 9095, 9105, 50], ["2026-11-16T09:16:00+05:30", 9105, 9120, 9100, 9118, 40]] });
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const client = new SmartApiClient({ apiKey: "k", clientCode: "C1", pin: "1234", totpSecret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" }, { fetchImpl, dataDir: tmpdir() });
  const candles = await client.candles({ exch: "NSE", token: "99926000" }, istToMs("2026-11-16", "09:00"), istToMs("2026-11-16", "10:00"));
  assert.equal(logins, 2); // first login, then again after AG8001
  assert.equal(candles.length, 2); assert.equal(candles[1].close, 9118);
  const login = calls.find(c => c.url.includes("loginByPassword"));
  assert.equal(login.body.clientcode, "C1"); assert.match(login.body.totp, /^\d{6}$/);
  const hist = calls.filter(c => c.url.includes("getCandleData")).at(-1);
  assert.equal(hist.headers.Authorization, "Bearer jwt2");
  assert.deepEqual([hist.body.fromdate, hist.body.todate, hist.body.exchange, hist.body.symboltoken], ["2026-11-16 09:00", "2026-11-16 10:00", "NSE", "99926000"]);
  const noCreds = new SmartApiClient({ apiKey: "", clientCode: "", pin: "" }, { fetchImpl, dataDir: tmpdir() });
  await assert.rejects(noCreds.login(), /credentials missing/);
});

test("SmartAPI client waits and retries when Angel One rate-limits history, and spaces history calls", async () => {
  const times = [];
  let limitedLeft = 2;
  const fetchImpl = async (url) => {
    const json = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });
    if (url.includes("loginByPassword")) return json({ status: true, data: { jwtToken: "jwt", feedToken: "f" } });
    times.push(Date.now());
    if (limitedLeft-- > 0) return limitedLeft % 2 ? json({ message: "Too many requests" }, 429) : { ok: false, status: 403, json: async () => { throw new Error("html"); } };
    return json({ status: true, data: [["2026-11-30T09:15:00+05:30", 1, 2, 0.5, 1.5, 10]] });
  };
  const client = new SmartApiClient({ apiKey: "k", clientCode: "C", pin: "1", totpSecret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" }, { fetchImpl, dataDir: tmpdir(), backoffMs: 5, historyGapMs: 60 });
  const from = istToMs("2026-11-30", "09:00"), to = istToMs("2026-11-30", "10:00");
  const [a, b] = await Promise.all([client.candles({ exch: "NSE", token: "1" }, from, to), client.candles({ exch: "BSE", token: "2" }, from, to)]);
  assert.equal(a.length, 1); assert.equal(b.length, 1); // 429 and 403 were retried, not fatal
  assert.ok(times.at(-1) - times[0] >= 55, "second history call waited for its slot");
});

test("demo feed produces a working desk with option premiums for every product", async () => {
  const feed = new DemoFeed({ speed: 1 });
  const all = "CRUDEOILM,SILVERM,NIFTY,BANKNIFTY,FINNIFTY,MIDCPNIFTY,SENSEX,BANKEX";
  const config = readConfig({ PRODUCTS: all, MARKETPILOT_DATA_DIR: mkdtempSync(path.join(tmpdir(), "mp-")) });
  const desk = new Desk(config, feed, { journal: new Journal(config.dataDir), notifier: new Notifier({}, { log: () => {} }) });
  await desk.start(); desk.stop();
  const snap = desk.snapshot();
  assert.deepEqual(snap.products.map(p => p.key), all.split(","));
  for (const p of snap.products) { assert.ok(p.status.ready, p.key); assert.ok(p.price > 0, p.key); assert.ok(p.lotSize > 0, p.key); }
  assert.deepEqual(snap.products.filter(p => p.kind === "INDEX").map(p => p.lotSize), [65, 30, 60, 120, 20, 30]);
  assert.equal(snap.products.find(p => p.key === "SENSEX").session.squareOff, "15:15");
  // Per-instrument settings: Sensex on 3-minute candles while the rest stay on 5.
  const cfg2 = readConfig({ PRODUCTS: "NIFTY,SENSEX", SENSEX_TIMEFRAME: "3", MARKETPILOT_DATA_DIR: mkdtempSync(path.join(tmpdir(), "mp-")) });
  const desk2 = new Desk(cfg2, new DemoFeed({ speed: 1 }), { journal: new Journal(cfg2.dataDir), notifier: new Notifier({}, { log: () => {} }) });
  await desk2.start(); desk2.stop();
  const s2 = desk2.snapshot().products;
  assert.deepEqual(s2.map(p => p.timeframe), [5, 3]);
  const c = s2[1].candles; assert.equal(c[1].time - c[0].time, 3 * 60000);
  const [k] = feed.optionMeta.keys(); const [exch, token] = k.split("|");
  const q = await feed.quotes([{ exch, token }]);
  assert.ok([...q.values()][0].ltp > 0);
});

test("dashboard problem messages clear themselves after 2 minutes", async () => {
  const { desk } = setup();
  await desk.start(); desk.stop();
  desk.notice("Internet problem: couldn't reach Angel One (fetch failed).");
  assert.match(desk.snapshot().feed.message, /Internet problem/);
  desk.status.messageAt -= 121000;
  assert.equal(desk.snapshot().feed.message, "");
});

test("paper history: per-day summary with running total, day CSV, and one Telegram report per day", async () => {
  const { summarizeDays, dayReport, tradesCsv, tradesOfDay } = await import("../src/history.js");
  const at = (day, hhmm) => istToMs(day, hhmm);
  const mk = (day, label, pnl) => ({ label, kind: "OPTION", side: "BUY", symbol: "X", entryTime: at(day, "10:00"), exitTime: at(day, "11:00"), entryPrice: 100, exitPrice: 110, pnl, reason: "Target hit" });
  const closed = [mk("2026-11-30", "Sensex", 1200), mk("2026-11-30", "Nifty 50", -400), mk("2026-12-01", "Sensex", -300), mk("2026-12-01", "Crude Oil Mini", 900), mk("2026-12-01", "Crude Oil Mini", 150)];
  const days = summarizeDays(closed);
  assert.deepEqual(days.map(d => [d.day, d.trades, d.pnl, d.total]), [["2026-12-01", 3, 750, 1550], ["2026-11-30", 2, 800, 800]]);
  assert.deepEqual(days[0].products["Crude Oil Mini"], { trades: 2, pnl: 1050 });
  assert.equal(tradesCsv(tradesOfDay(closed, "2026-12-01")).split("\n").length, 4);
  const text = dayReport(closed, "2026-12-01");
  assert.match(text, /Trades you could take: 3 \(2 won, 1 lost\)/); assert.match(text, /Day result: ₹750/); assert.match(text, /Running total since 2026-11-30: ₹1,550 over 2 days/);
  assert.equal(dayReport(closed, "2026-12-02"), null);

  const { desk, feed, config } = setup({ DAILY_REPORT: "23:20" });
  await desk.start(); desk.stop();
  desk.closed = closed;
  const sent = [], docs = [];
  desk.notifier.send = async t => { sent.push(t); return true; };
  desk.notifier.sendDocument = async (name, csv) => { docs.push(name); return true; };
  assert.equal(await desk.dailyReport(at("2026-12-01", "23:00")), false); // too early
  assert.equal(await desk.dailyReport(at("2026-12-01", "23:21")), true);
  assert.equal(await desk.dailyReport(at("2026-12-01", "23:40")), false); // only once a day
  assert.equal(sent.length, 1); assert.deepEqual(docs, ["marketpilot-2026-12-01.csv"]);
  assert.equal(new Journal(config.dataDir).lastReportDay(), "2026-12-01"); // survives restarts
  feed.t = at("2026-12-01", "12:00");
  const snap = desk.snapshot();
  assert.equal(snap.today, "2026-12-01"); assert.equal(snap.closed.length, 3); assert.equal(snap.history.length, 2);
});

test("alerts say SKIP in plain words when a rule says no, and stay quiet about skipped trades' stops", async () => {
  const { entryMessage, exitMessage, trailMessage } = await import("../src/messages.js");
  const plan = { kind: "OPTION", type: "CE", strike: 157000, expiry: "2026-12-28", lotSize: 5, premium: 7896.5, outlay: 39482.5, premiumStop: 7762, premiumTarget: 8165.5,
    verdict: "SKIP", skip: ["This trade costs ₹39,483 — more than your ₹31,000.", "You've already had 5 trades today (your limit is 4)."], careful: [] };
  const msg = entryMessage({ label: "Silver Mini", side: "BUY", plan });
  assert.equal(msg, "🚫 SKIP THIS ONE — Silver Mini\n\nSilver Mini is starting to go UP, but:\n• This trade costs ₹39,483 — more than your ₹31,000.\n• You've already had 5 trades today (your limit is 4).\n\nDon't buy. No action needed.");
  const trade = { verdict: "SKIP", label: "Silver Mini" };
  assert.equal(trailMessage({ trade, optionStop: 7900, kind: "breakeven" }), null);
  assert.equal(exitMessage({ trade, closed: { reason: "Target hit", priced: true, pnl: 1285 }, dayPnl: 0 }), "ℹ️ Paper only: the Silver Mini trade you skipped would have made ₹1,285.");
  const careful = entryMessage({ label: "Nifty 50", side: "SELL", plan: { ...plan, type: "PE", strike: 26200, expiry: "2026-12-08", lotSize: 65, premium: 120, outlay: 7800, verdict: "CAREFUL", skip: [], careful: ["If it goes wrong you could lose about ₹733 (your limit is ₹620)."] } });
  assert.match(careful, /^🟡 BUY \(be careful\) — Nifty PUT \(PE\)\n\(profit if Nifty goes DOWN\)/);
  assert.match(careful, /Buy: {4}Nifty 8 Dec 26,200 PE/);
  assert.match(careful, /⚠️ If it goes wrong you could lose about ₹733/);
  const be = trailMessage({ trade: { verdict: "BUY", optionName: "Nifty 8 Dec 26,200 CE" }, optionStop: 121.5, kind: "breakeven" });
  assert.equal(be, "🛡️ Nifty 8 Dec 26,200 CE is in profit.\nMove your stop-loss to ₹121.5.\nNow this trade can't turn into a loss.");
});

test("today's review fixes: skipped alerts don't count as your results or limits, and only one index trade at a time", async () => {
  const { summarizeDays, dayReport } = await import("../src/history.js");
  const at = (h) => istToMs("2026-12-03", h);
  const mk = (label, pnl, verdict) => ({ label, kind: "OPTION", side: "BUY", symbol: "X", entryTime: at("10:00"), exitTime: at("11:00"), entryPrice: 1, exitPrice: 1, pnl, reason: "Stop-loss hit", verdict });
  const closed = [mk("Sensex", 366, "BUY"), mk("Nifty 50", -706.75, "SKIP"), mk("Silver Mini", -2267.5, "SKIP"), mk("Bank Nifty", -661.5, "CAREFUL")];
  const [d] = summarizeDays(closed);
  assert.deepEqual([d.trades, d.pnl, d.skipped, d.skippedPnl, d.total], [2, -295.5, 2, -2974.25, -295.5]);
  assert.match(dayReport(closed, "2026-12-03"), /Skipped alerts \(info only\): 2, would have been -₹2,974/);

  const { desk, feed } = setup({ PRODUCTS: "NIFTY", INDEX_ENTRY_END: "22:00", INDEX_SQUARE_OFF: "22:30" }, niftyRows);
  await desk.start(); desk.stop();
  desk.closed = closed.map(t => ({ ...t, exitTime: feed.t - 1000 }));
  const day = desk.dayStats(istDay(feed.t));
  assert.equal(day.trades, 2); assert.equal(day.pnl, -295.5); assert.equal(day.skipped, 2);
  // Another index (Sensex) already open → a new Nifty signal is SKIP with a plain reason.
  desk.open.push({ product: "SENSEX", label: "Sensex", verdict: "BUY", entryTime: feed.t, side: "SELL", kind: "OPTION" });
  feed.premiums.set("NFO|14", { ltp: 1.2, bid: 1.15, ask: 1.25 });
  await desk.enter(desk.products.get("NIFTY"), { side: "BUY", price: 100.9, stop: 100.5, target: 101.7, risk: 0.4, time: feed.t, reason: "test" });
  const sig = desk.signals.at(-1);
  assert.equal(sig.plan.verdict, "SKIP");
  assert.match(sig.plan.skip[0], /You already have a Sensex trade open/);
});

test("SmartAPI funds() reads your available money from Angel One (read-only RMS)", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, method: opts?.method, body: opts?.body });
    if (url.includes("loginByPassword")) return { ok: true, status: 200, json: async () => ({ status: true, data: { jwtToken: "j", feedToken: "f" } }) };
    return { ok: true, status: 200, json: async () => ({ status: true, data: { net: "48250.75", availablecash: "40000", utiliseddebits: "1200" } }) };
  };
  const client = new SmartApiClient({ apiKey: "k", clientCode: "C", pin: "1", totpSecret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" }, { fetchImpl, dataDir: tmpdir() });
  const f = await client.funds();
  assert.equal(f.available, 48250.75); assert.equal(f.cash, 40000);
  const rms = calls.find(c => c.url.endsWith("/user/v1/getRMS"));
  assert.equal(rms.method, "GET"); assert.equal(rms.body, undefined);
});

test("mood filter: an index CALL alert is skipped when most stocks are falling, and alerts show the mood", async () => {
  const bearish = { up: 40, down: 172, total: 212, score: -62, label: "BEARISH", time: Date.now() };
  for (const filter of ["true", "false"]) {
    const { desk, feed, sent } = setup({ PRODUCTS: "NIFTY", MOOD_FILTER: filter, INDEX_ENTRY_END: "22:00", INDEX_SQUARE_OFF: "22:30" }, niftyRows);
    await desk.start(); desk.stop();
    desk.moodTracker = { fresh: () => bearish, mood: bearish, refresh: async () => bearish };
    feed.premiums.set("NFO|14", { ltp: 1.2, bid: 1.15, ask: 1.25 });
    await desk.enter(desk.products.get("NIFTY"), { side: "BUY", price: 100.9, stop: 100.5, target: 101.7, risk: 0.4, time: feed.t, reason: "test" });
    const plan = desk.signals.at(-1).plan;
    if (filter === "true") { assert.equal(plan.verdict, "SKIP"); assert.match(plan.skip.join(" "), /Most stocks are falling right now \(172 of 212\)/); }
    else { assert.notEqual(plan.verdict, "SKIP"); assert.match(sent.at(-1), /Market mood: 🔴 most stocks falling \(40 up, 172 down\)/); }
    assert.equal(desk.snapshot().mood.label, "BEARISH");
  }
});

test("demo feed provides a Market Mood", async () => {
  const feed = new DemoFeed({ speed: 1 });
  const config = readConfig({ PRODUCTS: "NIFTY", MARKETPILOT_DATA_DIR: mkdtempSync(path.join(tmpdir(), "mp-")) });
  const desk = new Desk(config, feed, { journal: new Journal(config.dataDir), notifier: new Notifier({}, { log: () => {} }) });
  await desk.start(); desk.stop();
  const m = await desk.moodTracker.refresh({ force: true });
  assert.equal(m.total, 40); assert.ok(["BULLISH", "BEARISH", "MIXED"].includes(m.label)); assert.equal(m.topUp.length, 8);
});
