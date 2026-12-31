import { EventEmitter } from "node:events";
import { PRODUCTS, resolveRisk } from "./config.js";
import { aggregate, CandleBuilder } from "./candles.js";
import { Strategy } from "./strategy.js";
import { selectContracts, pickOption, nearbyOptions, instKey } from "./contracts.js";
import { planTrade } from "./risk.js";
import { istDay, istClock } from "./time.js";
import { summarizeDays, tradesOfDay, tradesCsv, dayReport } from "./history.js";
import { entryMessage, exitMessage, trailMessage, optionName } from "./messages.js";
import { MoodTracker, moodBlocks } from "./mood.js";
import { shieldCheck, shieldStatus } from "./shield.js";
import { NseInfo } from "./nse.js";

const fmt = n => (n == null ? "—" : Number(n).toLocaleString("en-IN", { maximumFractionDigits: 2 }));
const rupees = n => `${n < 0 ? "-" : ""}₹${Math.abs(n).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;

/**
 * The trading desk: turns live ticks into candles, runs the strategy for each
 * product, prices the CE/PE (or futures) plan, sends alerts and keeps a paper
 * record of every signal's outcome. It never places orders.
 *
 * Instruments are identified by "EXCH|token" keys (tokens repeat across exchanges).
 * `feed` provides: now(), contracts(productKeys) -> rows, history(inst, from, to),
 * subscribe(keys), quotes(instruments) -> Map(key -> quote), and calls desk.onTick(tick).
 */
export class Desk extends EventEmitter {
  constructor(config, feed, { journal, notifier } = {}) {
    super();
    this.config = config; this.feed = feed; this.journal = journal; this.notifier = notifier;
    this.products = new Map(); // product key -> desk state
    this.quotes = new Map();   // "EXCH|token" -> latest tick
    this.open = journal?.loadOpen() ?? []; // open paper trades
    this.closed = journal?.closedTrades() ?? [];
    this.signals = [];         // recent signals (newest last)
    this.status = { feed: "starting", lastTick: null, message: "" };
    // Market Mood needs an index product and a feed that can list F&O stocks.
    const hasIndex = config.products.some(k => PRODUCTS[k]?.kind === "INDEX");
    const hasCommodity = config.products.some(k => PRODUCTS[k]?.kind === "COMMODITY");
    this.moodTracker = config.marketMood && (hasIndex || hasCommodity) && feed.universe
      ? new MoodTracker({ universe: () => feed.universe(), quotes: i => feed.quotes(i), oiBuildup: feed.oiBuildup ? t => feed.oiBuildup(t) : null, ...(feed.previousOi ? { previousOi: () => feed.previousOi() } : {}), ...(feed.candles ? { candles: (i, f, t, iv) => feed.candles(i, f, t, iv) } : {}) },
        { dataDir: config.dataDir, threshold: config.moodThreshold, now: () => this.now(), commodities: hasCommodity,
        nse: feed.nseInfo ? { get: () => feed.nseInfo() } : feed.wantsNse ? new NseInfo({ dataDir: config.dataDir, now: () => this.now() }) : null })
      : null;
  }

  now() { return this.feed.now ? this.feed.now() : Date.now(); }

  /** Your money right now (from Angel One when CAPITAL=auto) and the rupee limits that follow from it. */
  risk() { return resolveRisk(this.config.riskRules ?? this.config.risk, this.funds?.available); }

  /** Read available funds from Angel One (read-only). Every 5 minutes, or sooner when `maxAgeMs` says so. */
  async refreshFunds(maxAgeMs = 300000) {
    if (!this.config.riskRules?.capitalAuto || !this.feed.funds || this.fundsLoading) return;
    if (this.funds && Date.now() - this.funds.time < maxAgeMs) return;
    this.fundsLoading = true;
    try { this.funds = await this.feed.funds(); }
    catch (e) { if (!this.funds) this.notice(`Couldn't read your available money from Angel One (${e.message}); using CAPITAL from settings.`); }
    finally { this.fundsLoading = false; }
  }

  /** Show a problem on the dashboard; it disappears by itself after 2 minutes unless it happens again. */
  notice(message) { this.status.message = message; this.status.messageAt = Date.now(); }

  async start() {
    const keys = this.config.products;
    const rows = await this.feed.contracts(keys);
    const today = istDay(this.now());
    for (const key of keys) {
      const product = PRODUCTS[key];
      const { underlying, optionExpiry, chain, multiplier } = selectContracts(rows, product, today, { skipExpiryDay: this.config.skipExpiryDay });
      if (!underlying) { this.notice(`No ${product.label} ${product.kind === "INDEX" ? "index" : "futures"} found in the instrument list`); continue; }
      const trade = key === "CRUDEOILM" ? this.config.crudeTrade : "OPTIONS";
      const session = product.kind === "INDEX" ? this.config.indexSession : {};
      const p = { key, product, underlying, uKey: instKey(underlying), optionExpiry, chain, multiplier, trade, notes: [],
        strategy: null, builder: null };
      // Estimated costs expressed in chart points (for "breakeven + costs"): options move ≈ delta × the chart.
      const delta = trade === "OPTIONS" ? ({ ATM: 0.5, ITM1: 0.6, OTM1: 0.4 }[this.config.optionStrike] ?? 0.5) : 1;
      const costPoints = multiplier ? this.config.risk.costPerTrade / (multiplier * delta) : 0;
      p.settings = { ...this.config.strategy, ...session, ...(this.config.productStrategy?.[key] ?? {}) };
      p.strategy = new Strategy({ ...p.settings, tick: underlying.tickSize, costPoints });
      if (product.kind === "COMMODITY" && underlying.lotSize && underlying.lotSize !== product.lot) p.notes.push(`Instrument list lot size is ${underlying.lotSize}, app assumes ${product.lot}; check MCX specs`);
      if (!chain.length) p.notes.push("No option contracts found — showing direction only");
      p.builder = new CandleBuilder(p.settings.timeframe, { onClose: c => this.onCandleClose(p, c) });
      const to = this.now(), from = to - 7 * 86400000;
      let history = [];
      try { history = await this.feed.history(underlying, from, to); } catch (e) { p.historyFailed = true; p.notes.push(`Could not load past candles yet (${e.message}); retrying every 2 minutes`); }
      p.builder.seed(aggregate(history, p.settings.timeframe), to);
      p.strategy.warm(p.builder.closed);
      // Restore an open paper trade after a restart so its stop/target keep being watched.
      const restored = this.open.find(t => t.product === key);
      if (restored) p.strategy.position = { side: restored.side, entry: restored.futuresEntry, stop: restored.stop, target: restored.target,
        risk: Math.abs(restored.target - restored.futuresEntry) / p.settings.riskReward, time: restored.entryTime, kind: restored.entryKind, orbHigh: restored.orbHigh, orbLow: restored.orbLow };
      this.products.set(key, p);
      this.feed.subscribe([p.uKey]);
      this.resubscribeOptions(p, history.at(-1)?.close);
    }
    this.status.feed = "running";
    this.timer = setInterval(() => this.housekeeping(), 1000);
    this.emit("update");
  }

  stop() { clearInterval(this.timer); }

  resubscribeOptions(p, price) {
    if (!p.chain.length || !(price > 0)) return;
    const keys = nearbyOptions(p.chain, price, 3).map(instKey);
    for (const t of this.open.filter(o => o.product === p.key && o.optionKey)) keys.push(t.optionKey);
    this.feed.subscribe(keys);
  }

  /** If past candles failed to load at startup, keep trying (one product at a time) until they do. */
  async retryHistory() {
    const p = [...this.products.values()].find(x => x.historyFailed);
    if (!p || this.historyRetrying) return;
    this.historyRetrying = true;
    try {
      const to = this.now();
      const history = await this.feed.history(p.underlying, to - 7 * 86400000, to);
      if (history.length) {
        p.builder.seed(aggregate(history, p.settings.timeframe), to);
        if (!p.strategy.position) p.strategy.warm(p.builder.closed);
        p.historyFailed = false;
        p.notes = p.notes.filter(n => !n.startsWith("Could not load past candles"));
        this.emit("update");
      }
    } catch { /* try again next minute */ }
    finally { this.historyRetrying = false; }
  }

  /** Once a day after DAILY_REPORT (IST), send the day's paper results + CSV to Telegram. */
  async dailyReport(now = this.now()) {
    const at = this.config.dailyReport, day = istDay(now);
    if (!at || istClock(now) < at || this.journal?.lastReportDay?.() === day || this.reportedDay === day) return false;
    this.reportedDay = day;
    this.journal?.setLastReportDay?.(day);
    const text = dayReport(this.closed, day);
    if (!text) return false;
    await this.notifier?.send(text);
    await this.notifier?.sendDocument?.(`marketpilot-${day}.csv`, tradesCsv(tradesOfDay(this.closed, day)), `Paper trades ${day}`);
    return true;
  }

  housekeeping() {
    const now = this.now();
    this.dailyReport(now).catch(() => {});
    this.refreshFunds().catch(() => {});
    this.moodTracker?.refresh().then(m => { if (m && m !== this.lastMood) { this.lastMood = m; this.emit("update"); } }).catch(e => { if (!this.moodWarned) { this.moodWarned = true; this.notice(`Market Mood couldn't load (${e.message}). Alerts still work.`); } });
    for (const p of this.products.values()) p.builder.flush(now);
    if (!this.lastHistoryRetry || now - this.lastHistoryRetry > 120000) { this.lastHistoryRetry = now; this.retryHistory(); }
    if (!this.lastOptionRefresh || now - this.lastOptionRefresh > 60000) {
      this.lastOptionRefresh = now;
      for (const p of this.products.values()) this.resubscribeOptions(p, this.price(p));
    }
    this.emit("tick");
  }

  price(p) { return this.quotes.get(p.uKey)?.ltp ?? p.builder.all().at(-1)?.close ?? null; }

  onTick(tick) {
    const key = tick.key ?? `${tick.exch}|${tick.token}`;
    this.quotes.set(key, tick);
    this.status.lastTick = Math.max(this.status.lastTick ?? 0, tick.time);
    for (const p of this.products.values()) {
      if (key !== p.uKey) continue;
      p.builder.tick(tick.ltp, tick.time, tick.volume);
      this.handle(p, p.strategy.onPrice(tick.ltp, tick.time));
    }
    this.emit("tick");
  }

  onCandleClose(p, candle) { this.handle(p, p.strategy.onCandle(candle)); }

  /**
   * Today's numbers for YOUR rules: only trades you could actually take count
   * (alerts marked SKIP are paper-only information and don't use up your limits).
   */
  dayStats(day = istDay(this.now())) {
    const taken = t => t.verdict !== "SKIP";
    const closedToday = this.closed.filter(t => istDay(t.exitTime) === day);
    const openToday = this.open.filter(t => istDay(t.entryTime) === day);
    return {
      pnl: closedToday.filter(taken).reduce((s, t) => s + t.pnl, 0),
      trades: closedToday.filter(taken).length + openToday.filter(taken).length,
      skippedPnl: closedToday.filter(t => !taken(t)).reduce((s, t) => s + t.pnl, 0),
      skipped: closedToday.filter(t => !taken(t)).length + openToday.filter(t => !taken(t)).length,
    };
  }

  /** Events for one product are processed strictly in order (entry pricing awaits a quote). */
  handle(p, events) {
    if (!events.length) return p.queue;
    p.queue = (p.queue ?? Promise.resolve()).then(() => this.process(p, events));
    return p.queue;
  }

  async process(p, events) {
    for (const ev of events) {
      try {
        if (ev.type === "ENTRY") await this.enter(p, ev);
        else if (ev.type === "EXIT") await this.exit(p, ev);
        else if (ev.type === "TRAIL") await this.trail(p, ev);
      } catch (error) { this.notice(`Signal handling error: ${error.message}`); }
    }
    if (events.length) this.emit("update");
  }

  async optionPremium(inst) {
    const key = instKey(inst);
    let q = this.quotes.get(key);
    if (!q || this.now() - q.time > 60000) {
      try { const got = await this.feed.quotes([inst]); q = got.get(key) ?? q; if (q) this.quotes.set(key, q); } catch { /* use what we have */ }
    }
    return q ? { buy: q.ask ?? q.ltp, sell: q.bid ?? q.ltp, ltp: q.ltp } : null;
  }

  async enter(p, ev) {
    await this.refreshFunds(60000); // use your up-to-date balance for this alert
    const cfg = this.config, day = this.dayStats(), money = this.risk();
    // Nifty, Bank Nifty and Sensex move together: a second index trade at the same time is the same bet twice.
    const extraSkip = [];
    if (p.product.kind === "INDEX") {
      const other = this.open.find(t => t.verdict !== "SKIP" && PRODUCTS[t.product]?.kind === "INDEX");
      if (other) extraSkip.push(`You already have a ${other.label.replace(/ 50$/, "")} trade open. Indices move together, so one index trade at a time is enough.`);
      if (cfg.moodFilter) {
        const block = moodBlocks(ev.side, this.moodTracker?.fresh());
        if (block) extraSkip.push(block);
      }
    }
    // Safety Shield: losing streak, weekly limit, profit protection, auto-pause, news times.
    const shield = shieldCheck({ productKey: p.key, kind: p.product.kind, time: ev.time, history: this.closed, capital: money.capital, rules: cfg.shield });
    extraSkip.push(...shield.skip);
    const extraCareful = shield.careful;
    const mood = p.product.kind === "INDEX" ? this.moodTracker?.fresh() ?? null : null;
    const commodityFlow = p.product.kind === "COMMODITY" ? this.moodTracker?.commodity(p.product.key) ?? null : null;
    const risk = { ...money, riskReward: p.settings.riskReward, ...(shield.maxLots ? { maxLots: Math.min(money.maxLots ?? 5, shield.maxLots) } : {}) }; // your live money + per-instrument target (e.g. SENSEX_RISK_REWARD)
    const futuresPlan = p.product.futures ? planTrade({ product: p.product, multiplier: p.multiplier, entry: ev, risk, day, extraSkip, extraCareful }) : null;
    let optionPlan = null;
    if (p.product.options && p.chain.length) {
      const option = pickOption(p.chain, ev.price, ev.side, cfg.optionStrike);
      if (option) {
        this.feed.subscribe([instKey(option)]);
        const prem = await this.optionPremium(option);
        optionPlan = planTrade({ product: p.product, multiplier: p.multiplier ?? option.lotSize, entry: ev, risk, moneyness: cfg.optionStrike, option, premium: prem?.buy ?? null, day, extraSkip, extraCareful });
      }
    }
    const primary = (p.trade === "OPTIONS" && optionPlan) || futuresPlan || optionPlan
      || { kind: "DIRECTION", action: ev.side === "BUY" ? "BULLISH" : "BEARISH", warnings: ["No option contract available — direction only"] };
    const signal = {
      id: `${p.key}-${ev.time}`, product: p.key, label: p.product.label, side: ev.side, time: ev.time,
      futures: { symbol: p.underlying.symbol, price: ev.price, stop: ev.stop, target: ev.target },
      reason: ev.reason, plan: primary, alternative: primary === optionPlan ? futuresPlan : optionPlan, status: "OPEN",
    };
    this.signals.push(signal); this.signals = this.signals.slice(-50);
    const isOption = primary.kind === "OPTION";
    const trade = { id: signal.id, product: p.key, label: p.product.label, side: ev.side, kind: primary.kind, entryTime: ev.time,
      futuresEntry: ev.price, stop: ev.stop, target: ev.target, multiplier: (isOption ? primary.lotSize : p.multiplier) * (primary.lots || 1), lots: primary.lots || 1, cost: money.costPerTrade,
      symbol: isOption ? primary.symbol : p.underlying.symbol, optionKey: isOption ? `${primary.exch}|${primary.token}` : null,
      entryPrice: isOption ? primary.premium : primary.kind === "FUTURES" ? ev.price : null, warnings: primary.warnings,
      verdict: primary.verdict, optionName: isOption ? optionName(p.product.label, primary) : null, delta: primary.delta ?? 0.5,
      entryKind: p.strategy.position?.kind, orbHigh: p.strategy.position?.orbHigh, orbLow: p.strategy.position?.orbLow };
    this.open.push(trade);
    this.journal?.saveOpen(this.open);
    this.journal?.append({ record: "SIGNAL", ...signal });
    await this.notifier?.send(entryMessage({ label: p.product.label, side: ev.side, plan: primary, unit: p.product.unit, mood, commodityFlow }));
  }

  async exit(p, ev) {
    const idx = this.open.findIndex(t => t.product === p.key);
    if (idx < 0) return;
    const t = this.open[idx];
    let exitPrice = t.kind === "FUTURES" ? ev.price : null;
    if (t.kind === "OPTION" && t.optionKey) {
      const [exch, token] = t.optionKey.split("|");
      exitPrice = (await this.optionPremium({ exch, token }))?.sell ?? null;
    }
    const priced = t.entryPrice != null && exitPrice != null;
    const pnl = priced ? (t.kind === "OPTION" ? exitPrice - t.entryPrice : (exitPrice - t.entryPrice) * (t.side === "BUY" ? 1 : -1)) * t.multiplier - t.cost : 0;
    const closed = { ...t, record: "CLOSED", exitTime: ev.time, exitPrice, futuresExit: ev.price, reason: ev.reason, pnl: Math.round(pnl * 100) / 100, priced };
    this.open.splice(idx, 1);
    this.closed.push(closed);
    this.journal?.saveOpen(this.open);
    this.journal?.append(closed);
    const s = this.signals.find(x => x.id === t.id); if (s) { s.status = "CLOSED"; s.result = closed; }
    const day = this.dayStats();
    const text = exitMessage({ trade: t, closed, dayPnl: day.pnl });
    if (text) await this.notifier?.send(text);
    // If this exit means "stop trading", say so once, clearly.
    if (t.verdict !== "SKIP" && this.config.shield?.on) {
      const stop = shieldCheck({ productKey: "*", kind: "*", time: ev.time + 1, history: this.closed, capital: this.risk().capital, rules: { ...this.config.shield, autoPause: false, newsDays: [], crudeReport: false } });
      const key = `${istDay(ev.time)}|${stop.skip[0] ?? ""}`;
      if (stop.skip.length && this.shieldNotified !== key) {
        this.shieldNotified = key;
        await this.notifier?.send(["🛑 STOP TRADING FOR NOW", "", ...stop.skip.map(x => `• ${x}`), "", "I'll keep watching on paper. New alerts will be marked SKIP."].join("\n"));
      }
    }
  }

  async trail(p, ev) {
    const t = this.open.find(x => x.product === p.key);
    if (!t) return;
    t.stop = ev.stop; this.journal?.saveOpen(this.open);
    // Translate the new chart stop into an option price: current premium minus delta × distance to the stop.
    let optionStop = null;
    if (t.kind === "OPTION" && t.optionKey) {
      const q = this.quotes.get(t.optionKey), mark = q?.bid ?? q?.ltp, px = this.price(p);
      if (mark > 0 && px > 0) optionStop = Math.max(0.05, Math.round((mark - (t.delta ?? 0.5) * Math.abs(px - ev.stop)) * 20) / 20);
      if (/breakeven/.test(ev.reason) && t.entryPrice) optionStop = Math.max(optionStop ?? 0, t.entryPrice);
    }
    const text = trailMessage({ trade: t, optionStop, kind: /breakeven/.test(ev.reason) ? "breakeven" : "trail" });
    if (text) await this.notifier?.send(text);
  }

  /** Everything the dashboard shows. */
  snapshot() {
    const now = this.now();
    const products = [...this.products.values()].map(p => {
      const price = this.price(p), candles = p.builder.all().slice(-80);
      const st = p.strategy.status();
      const open = this.open.find(t => t.product === p.key) ?? null;
      let live = null;
      if (open) {
        const q = open.optionKey ? this.quotes.get(open.optionKey) : null;
        const mark = open.kind === "OPTION" ? q?.bid ?? q?.ltp ?? null : price;
        const pnl = mark != null && open.entryPrice != null ? (open.kind === "OPTION" ? mark - open.entryPrice : (mark - open.entryPrice) * (open.side === "BUY" ? 1 : -1)) * open.multiplier - open.cost : null;
        live = { ...open, stop: p.strategy.position?.stop ?? open.stop, mark, pnl };
      }
      const atm = price && p.chain.length ? ["BUY", "SELL"].map(side => {
        const o = pickOption(p.chain, price, side, this.config.optionStrike);
        const q = o ? this.quotes.get(instKey(o)) : null;
        return o ? { type: o.type, symbol: o.symbol, strike: o.strike, lotSize: o.lotSize, ltp: q?.ltp ?? null, bid: q?.bid ?? null, ask: q?.ask ?? null, lotCost: q?.ltp ? q.ltp * (p.multiplier ?? o.lotSize) : null } : null;
      }).filter(Boolean) : [];
      const last = this.signals.filter(s => s.product === p.key).at(-1) ?? null;
      const tick = this.quotes.get(p.uKey);
      return { key: p.key, label: p.product.label, kind: p.product.kind, exch: p.underlying.exch, unit: p.product.unit, trade: p.trade, underlying: p.underlying,
        optionExpiry: p.optionExpiry, lotSize: p.multiplier, timeframe: p.settings.timeframe, settings: { atrStop: p.settings.atrStop, riskReward: p.settings.riskReward, trailAtr: p.settings.trailAtr }, session: p.product.kind === "INDEX" ? this.config.indexSession : { entryStart: this.config.strategy.entryStart, entryEnd: this.config.strategy.entryEnd, squareOff: this.config.strategy.squareOff },
        price, prevClose: tick?.prevClose ?? null, tickTime: tick?.time ?? null, candles, status: st, open: live, lastSignal: last, options: atm, notes: p.notes,
        action: live ? "IN TRADE" : st.ready ? "WAIT" : "WARMING UP" };
    });
    const day = this.dayStats();
    const fresh = this.status.messageAt && Date.now() - this.status.messageAt < 120000;
    return { now, feed: { ...this.status, message: fresh ? this.status.message : "", ageSeconds: this.status.lastTick ? Math.round((now - this.status.lastTick) / 1000 / (this.feed.speed || 1)) : null },
      shield: shieldStatus({ history: this.closed, capital: this.risk().capital, rules: this.config.shield, time: now, products: [...this.products.values()].map(p => ({ key: p.key, label: p.product.label, kind: p.product.kind })) }),
      mood: this.moodTracker?.mood ? { ...this.moodTracker.mood, fresh: !!this.moodTracker.fresh(), filter: this.config.moodFilter } : null,
      funds: this.funds ? { available: this.funds.available, time: this.funds.time } : null,
      config: { risk: this.risk(), strategy: this.config.strategy, optionStrike: this.config.optionStrike, telegram: !!this.notifier?.telegram },
      day, products, signals: this.signals.slice(-20).reverse(), today: istDay(now),
      closed: tradesOfDay(this.closed, istDay(now)).reverse(), history: summarizeDays(this.closed).slice(0, 60), demo: !!this.feed.demo, demoSpeed: this.feed.speed ?? null };
  }
}
