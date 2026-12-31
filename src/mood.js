import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { sectorOf } from "./sectors.js";
import { findOrderBlocks } from "./orderblocks.js";
import { daysAway } from "./nse.js";
import { istDay, istMinutes, hhmmToMinutes } from "./time.js";

/**
 * Market Mood: how all F&O stocks are moving right now.
 *  - Breadth: how many are up vs down today (from their NSE share prices).
 *  - Build-up: price + open interest of their futures —
 *      price ↑ OI ↑ Long build-up (bullish)      price ↓ OI ↑ Short build-up (bearish)
 *      price ↑ OI ↓ Short covering (bullish)     price ↓ OI ↓ Long unwinding (bearish)
 * The mood filter uses it to skip index alerts that go against the whole market.
 */

export const BUILDUPS = ["Long build-up", "Short covering", "Short build-up", "Long unwinding"];

export function classifyBuildUp(pricePct, oiPct) {
  if (!Number.isFinite(pricePct) || !Number.isFinite(oiPct) || pricePct === 0 || oiPct === 0) return null;
  if (pricePct > 0) return oiPct > 0 ? "Long build-up" : "Short covering";
  return oiPct > 0 ? "Short build-up" : "Long unwinding";
}

/** Breadth score from today's % changes: (up − down) / total × 100, and a label. */
export function breadth(changes, threshold = 20) {
  const valid = changes.filter(Number.isFinite);
  const up = valid.filter(c => c > 0).length, down = valid.filter(c => c < 0).length, total = valid.length;
  const score = total ? Math.round(((up - down) / total) * 100) : 0;
  const label = !total ? "UNKNOWN" : score >= threshold ? "BULLISH" : score <= -threshold ? "BEARISH" : "MIXED";
  return { up, down, flat: total - up - down, total, score, label };
}

/**
 * Where the big money is going, from futures positions:
 *   buying side  = new buying (long build-up) + sellers running away (short covering)
 *   selling side = new selling (short build-up) + buyers running away (long unwinding)
 * score = (buying − selling) / total × 100, or null before there is any OI change to compare.
 */
export function moneyFlow(stocks) {
  const sum = type => Math.round(stocks.filter(s => s.buildup === type).reduce((a, s) => a + (s.valueCr || 0), 0));
  const newBuy = sum("Long build-up"), cover = sum("Short covering"), newSell = sum("Short build-up"), exit = sum("Long unwinding");
  const buy = newBuy + cover, sell = newSell + exit, total = buy + sell;
  return { buy, sell, newBuy, cover, newSell, exit, score: total ? Math.round(((buy - sell) / total) * 100) : null };
}

/**
 * One plain answer for the index trader: which side to focus on. Uses the share-price breadth, the
 * futures money flow and the index futures' own build-up (Nifty / Sensex), when available.
 */
export function verdict(mood, threshold = 20) {
  const parts = [mood.total ? mood.score : null, mood.flow?.score ?? null].filter(x => x != null);
  const idx = (mood.indices || []).filter(i => i.buildup);
  const idxScore = idx.length ? Math.round((idx.filter(i => /Long build|covering/.test(i.buildup)).length - idx.filter(i => /Short build|unwinding/.test(i.buildup)).length) / idx.length * 100) : null;
  if (idxScore != null) parts.push(idxScore);
  if (!parts.length) return { side: null, strength: null, score: 0, headline: "Waiting for market data", focus: "Nothing to do yet." };
  const score = Math.round(parts.reduce((a, x) => a + x, 0) / parts.length);
  const agree = parts.every(x => Math.sign(x) === Math.sign(score) && x !== 0);
  const strength = Math.abs(score) >= threshold * 2 && agree ? "Strong" : "Moderate";
  if (score >= threshold) return { side: "CALL", strength, score, headline: "Big players are BUYING", focus: "Focus on CALL (CE) alerts for Nifty / Sensex. Be careful with PUT alerts." };
  if (score <= -threshold) return { side: "PUT", strength, score, headline: "Big players are SELLING", focus: "Focus on PUT (PE) alerts for Nifty / Sensex. Be careful with CALL alerts." };
  return { side: null, strength: null, score, headline: "No clear side right now", focus: "Buyers and sellers are evenly matched. Wait, or take only BUY alerts with small size." };
}

/**
 * Strength score 0–100 for one stock, and its side:
 *   price move (up to 40)  — how far it has moved today
 *   big players (up to 30) — futures positions confirming the move (fresh positions count fully,
 *                            positions being closed count half)
 *   day range (up to 30)   — closing in on the day's high (bullish) or low (bearish)
 * Under 25 points, or a move under 0.3%, is "choppy" and stays off the boards.
 */
export function scoreStock(s) {
  const side = s.pct > 0 ? "BULLISH" : s.pct < 0 ? "BEARISH" : null;
  if (!side) return { side: "CHOPPY", score: 0 };
  const clamp = x => Math.max(0, Math.min(1, x));
  // With VWAP (the day's average price): move 35, big players 25, day range 20, VWAP 20; without it 40/30/30.
  const hasVwap = s.vwap > 0 && s.ltp > 0, w = hasVwap ? [35, 25, 20, 20] : [40, 30, 30, 0];
  let score = clamp(Math.abs(s.pct) / 3) * w[0];
  const fresh = s.buildup === "Long build-up" || s.buildup === "Short build-up", closing = s.buildup === "Short covering" || s.buildup === "Long unwinding";
  if (s.oiPct != null && (fresh || closing)) score += clamp(Math.abs(s.oiPct) / 5) * (fresh ? w[1] : w[1] / 2);
  if (s.high > s.low && s.ltp) score += clamp(side === "BULLISH" ? (s.ltp - s.low) / (s.high - s.low) : (s.high - s.ltp) / (s.high - s.low)) * w[2];
  if (hasVwap) score += clamp((((s.ltp - s.vwap) / s.vwap) * 100 * (side === "BULLISH" ? 1 : -1)) / 0.5) * w[3];
  score = Math.round(score);
  return { side: Math.abs(s.pct) < 0.3 || score < 25 ? "CHOPPY" : side, score };
}

/** The Stocks screen: ranked bullish / bearish boards, every stock for the X-ray, and sector flow. */
export function scanStocks(stocks, time, nse = null) {
  const today = istDay(time), ban = new Set(nse?.ban ?? []);
  const all = stocks.map(s => {
    const ev = nse?.events?.[s.name]?.[0];
    return { ...s, sector: sectorOf(s.name), ...scoreStock(s), ban: ban.has(s.name), event: ev ? { ...ev, inDays: daysAway(today, ev.day) } : null };
  });
  const board = side => all.filter(s => s.side === side).sort((a, b) => b.score - a.score).slice(0, 20).map((s, i) => ({ ...s, rank: i + 1 }));
  // Focus picks skip stocks in the F&O ban and stocks with results/board meetings today or tomorrow.
  const safe = s => !s.ban && !(s.event && s.event.inDays <= 1);
  const bySector = new Map();
  for (const s of all) {
    const g = bySector.get(s.sector) ?? { sector: s.sector, n: 0, up: 0, down: 0, sum: 0, flowCr: 0 };
    g.n++; g.sum += s.pct; if (s.pct > 0) g.up++; else if (s.pct < 0) g.down++;
    if (s.valueCr) g.flowCr += /Long build|covering/.test(s.buildup || "") ? s.valueCr : -s.valueCr;
    bySector.set(s.sector, g);
  }
  const sectors = [...bySector.values()].filter(g => g.sector !== "Others" || bySector.size === 1)
    .map(g => ({ sector: g.sector, stocks: g.n, up: g.up, down: g.down, pct: Math.round((g.sum / g.n) * 100) / 100, flowCr: Math.round(g.flowCr) }))
    .sort((a, b) => b.pct - a.pct);
  return { time, total: all.length, bullish: all.filter(s => s.side === "BULLISH").length, bearish: all.filter(s => s.side === "BEARISH").length,
    choppy: all.filter(s => s.side === "CHOPPY").length, bull: board("BULLISH"), bear: board("BEARISH"), sectors, all,
    focusBull: board("BULLISH").filter(safe).slice(0, 3), focusBear: board("BEARISH").filter(safe).slice(0, 3),
    nse: nse ? { ban: nse.ban?.length ?? null, events: nse.events ? true : false } : null };
}

/** Does the market mood allow this index trade? Returns a plain reason when it doesn't. */
export function moodBlocks(side, mood) {
  if (!mood || mood.label === "UNKNOWN") return null;
  if (side === "BUY" && mood.label === "BEARISH") return `Most stocks are falling right now (${mood.down} of ${mood.total}). Buying a CALL against the whole market is risky.`;
  if (side === "SELL" && mood.label === "BULLISH") return `Most stocks are rising right now (${mood.up} of ${mood.total}). Buying a PUT against the whole market is risky.`;
  return null;
}

/**
 * Keeps the Market Mood up to date during NSE hours. `source` provides:
 * universe() -> [{ name, eq, fut }], quotes(instruments) -> Map("EXCH|token" -> quote),
 * optional oiBuildup(datatype) -> [{ symbol, token, pct, oiChange }].
 */
export class MoodTracker {
  constructor(source, { dataDir, threshold = 20, everyMs = 60000, now = () => Date.now(), commodities = false, nse = null } = {}) {
    Object.assign(this, { source, dataDir, threshold, everyMs, now, commodities, nse });
    this.mood = null; this.loading = false; this.buildupApi = true;
  }

  nseOpen(t = this.now()) { const m = istMinutes(t); return m >= hhmmToMinutes("09:15") && m <= hhmmToMinutes("15:35"); }
  mcxOpen(t = this.now()) { const m = istMinutes(t); return this.commodities && m >= hhmmToMinutes("09:00") && m <= hhmmToMinutes("23:35"); }
  inSession(t = this.now()) { return this.nseOpen(t) || this.mcxOpen(t); }

  /** Yesterday's closing open interest per future token, saved by us (used when Angel's build-up list isn't available). */
  prevOiFile(day) { return path.join(this.dataDir, `fno-oi-${day}.json`); }
  loadPrevOi(today) {
    for (let back = 1; back <= 7; back++) {
      const d = istDay(Date.parse(`${today}T12:00:00+05:30`) - back * 86400000);
      try { return JSON.parse(readFileSync(this.prevOiFile(d), "utf8")); } catch { /* try the day before */ }
    }
    return {};
  }

  async refresh({ force = false } = {}) {
    const t = this.now();
    if (this.loading || (!force && !this.inSession(t)) || (!force && this.mood && t - this.mood.time < this.everyMs)) return this.mood;
    this.loading = true;
    try {
      this.universe ??= await this.source.universe();
      const day = istDay(t);
      // After NSE closes only the commodities move: keep the day's stock and index picture as it was.
      const comOnly = !force && !this.nseOpen(t) && this.mood && istDay(this.mood.time) === day;
      const u = comOnly ? this.universe.filter(s => s.commodity) : this.universe;
      const q = await this.source.quotes([...u.filter(s => s.eq).map(s => s.eq), ...u.map(s => s.fut)]);
      if (this.prevOi?.day !== day) this.prevOi = { day, oi: this.source.previousOi ? await this.source.previousOi() : this.loadPrevOi(day) };
      // Angel One's ready-made build-up lists (if the API answers); otherwise our own OI comparison.
      const api = new Map();
      if (this.buildupApi && this.source.oiBuildup) {
        try {
          for (const type of ["Long Built Up", "Short Built Up", "Short Covering", "Long Unwinding"]) {
            for (const r of await this.source.oiBuildup(type)) api.set(r.token, { type: { "Long Built Up": "Long build-up", "Short Built Up": "Short build-up", "Short Covering": "Short covering", "Long Unwinding": "Long unwinding" }[type], oiChange: Number.isFinite(r.oiChange) ? r.oiChange : null, oiPct: r.oi && r.oiChange ? (r.oiChange / (r.oi - r.oiChange)) * 100 : null });
          }
        } catch { this.buildupApi = false; } // fall back to our own OI comparison for the rest of the run
      }
      const stocks = [], indices = [], commodities = [], oiNow = { ...(comOnly ? this.oiSaved : {}) };
      for (const s of u) {
        const eq = s.eq ? q.get(`${s.eq.exch}|${s.eq.token}`) : null, fut = q.get(`${s.fut.exch}|${s.fut.token}`);
        const px = s.eq ? eq : fut; // an index has no share: its future's price tells the move
        if (!px?.ltp || !px?.prevClose) continue;
        const pct = ((px.ltp - px.prevClose) / px.prevClose) * 100;
        let oiPct = null, oiChange = null;
        if (fut?.oi) {
          oiNow[s.fut.token] = fut.oi;
          const prev = this.prevOi.oi[s.fut.token];
          if (prev) { oiChange = fut.oi - prev; oiPct = (oiChange / prev) * 100; }
        }
        const fromApi = api.get(s.fut.token);
        const buildup = fromApi?.type ?? classifyBuildUp(pct, oiPct);
        if (fromApi?.oiPct != null) oiPct = fromApi.oiPct;
        if (fromApi?.oiChange != null) oiChange = fromApi.oiChange;
        // Money behind the change in positions: contracts added or closed × futures price, in ₹ crore.
        const futPx = fut?.ltp || px.ltp;
        const valueCr = buildup && oiChange != null ? Math.round((Math.abs(oiChange) * futPx) / 1e5) / 100 : 0;
        const row = { name: s.name, ltp: px.ltp, pct: Math.round(pct * 100) / 100, oiPct: oiPct == null ? null : Math.round(oiPct * 10) / 10, buildup, valueCr,
          open: px.open ?? null, high: px.high ?? null, low: px.low ?? null, vwap: px.vwap ?? null, prevClose: px.prevClose };
        (s.commodity ? commodities : s.index ? indices : stocks).push(row);
      }
      // Save today's OI so tomorrow can compare against it.
      this.oiSaved = oiNow;
      if (Object.keys(oiNow).length && this.dataDir && !this.source.previousOi) { mkdirSync(this.dataDir, { recursive: true }); writeFileSync(this.prevOiFile(day), JSON.stringify(oiNow)); }
      if (comOnly) { this.mood = { ...this.mood, time: t, commodities }; return this.mood; }
      const b = breadth(stocks.map(s => s.pct), this.threshold);
      const counts = Object.fromEntries(BUILDUPS.map(k => [k, stocks.filter(s => s.buildup === k).length]));
      const sorted = [...stocks].sort((a, c) => c.pct - a.pct);
      const flow = moneyFlow(stocks);
      const byMoney = type => stocks.filter(s => s.buildup === type).sort((a, c) => c.valueCr - a.valueCr).slice(0, 8);
      this.mood = { ...b, time: t, counts, topUp: sorted.slice(0, 8), topDown: sorted.slice(-8).reverse(), buildupSource: api.size ? "angel" : "own",
        flow, indices, commodities, focusBuy: byMoney("Long build-up"), focusSell: byMoney("Short build-up") };
      this.mood.verdict = verdict(this.mood, this.threshold);
      this.recordFlow(day, t, stocks);
      let nse = null; try { nse = await this.nse?.get(); } catch { /* NSE info is optional */ }
      this.scan = { ...scanStocks(stocks, t, nse), flow: this.flowView() };
      const focus = [...this.scan.focusBull, ...this.scan.focusBear].map(s => s.name);
      this.warmOrderBlocks(focus);
      return this.mood;
    } finally { this.loading = false; }
  }

  /**
   * Order blocks for one stock, from its last ~10 days of 15-minute candles (cached 10 minutes).
   * Returns { bullish, bearish, price, candles } with the last 60 candles for the chart.
   */
  async orderBlocks(name) {
    this.obCache ??= new Map();
    const hit = this.obCache.get(name), t = this.now();
    if (hit && t - hit.at < 600000) return hit.data;
    if (!this.source.candles) return null;
    this.universe ??= await this.source.universe();
    const u = this.universe.find(s => s.name === name);
    if (!u) return null;
    const pending = this.obPending?.get(name);
    if (pending) return pending;
    (this.obPending ??= new Map());
    const job = (async () => {
      const candles = await this.source.candles(u.eq ?? u.fut, t - 10 * 86400000, t, "FIFTEEN_MINUTE");
      const zones = findOrderBlocks(candles);
      const data = { name, ...zones, candles: candles.slice(-60).map(c => [c.time, c.open, c.high, c.low, c.close].map((x, i) => i ? Math.round(x * 100) / 100 : x)) };
      this.obCache.set(name, { at: this.now(), data });
      return data;
    })().finally(() => this.obPending.delete(name));
    this.obPending.set(name, job);
    return job;
  }

  /** Load order blocks for the focus stocks in the background, one at a time. */
  warmOrderBlocks(names) {
    if (this.warming || !this.source.candles) return;
    this.warming = true;
    (async () => { for (const n of names) { try { await this.orderBlocks(n); } catch { /* shown as unavailable */ } } })().finally(() => { this.warming = false; });
  }

  /** Order-block summary for a stock if already loaded: is the price in or near a zone? */
  obSummary(name) {
    const d = this.obCache?.get(name)?.data; if (!d) return null;
    const b = d.bullish[0], r = d.bearish[0];
    return { bullish: b ? { low: b.low, high: b.high, distPct: b.distPct, inside: b.inside } : null, bearish: r ? { low: r.low, high: r.high, distPct: r.distPct, inside: r.inside } : null };
  }

  /** Each stock's % move through the day (one point per refresh), kept on disk so a restart keeps the day. */
  recordFlow(day, t, stocks) {
    const file = this.dataDir ? path.join(this.dataDir, `flow-${day}.json`) : null;
    if (this.flow?.day !== day) {
      this.flow = { day, times: [], paths: {}, bull: [], bear: [] };
      if (file) try { const f = JSON.parse(readFileSync(file, "utf8")); if (f.day === day) this.flow = f; } catch { /* first refresh today */ }
    }
    const f = this.flow, i = f.times.length;
    f.times.push(t);
    let bull = 0, bear = 0;
    for (const s of stocks) {
      (f.paths[s.name] ??= []).length = i; // a stock missing earlier gets gaps (null)
      f.paths[s.name].push(s.pct);
      const sc = scoreStock(s).side; if (sc === "BULLISH") bull++; else if (sc === "BEARISH") bear++;
    }
    f.bull.push(bull); f.bear.push(bear);
    if (file && i % 3 === 0) { mkdirSync(this.dataDir, { recursive: true }); writeFileSync(file, JSON.stringify(f)); }
  }

  /** The day's flow for the screen, thinned to at most 80 points. */
  flowView(maxPoints = 80) {
    const f = this.flow; if (!f?.times.length) return null;
    const n = f.times.length, step = Math.max(1, Math.ceil(n / maxPoints));
    const idx = []; for (let i = 0; i < n; i += step) idx.push(i); if (idx.at(-1) !== n - 1) idx.push(n - 1);
    const pick = a => idx.map(i => a[i] ?? null);
    return { times: pick(f.times), bull: pick(f.bull), bear: pick(f.bear), paths: Object.fromEntries(Object.entries(f.paths).map(([k, a]) => [k, pick(a).map(x => x == null ? null : Math.round(x * 100) / 100)])) };
  }

  /** The stock-market mood if it is recent enough to act on (within 10 minutes, today, NSE open). */
  fresh(t = this.now()) { return this.mood && this.nseOpen(t) && t - this.mood.time < 600000 && istDay(this.mood.time) === istDay(t) ? this.mood : null; }

  /** Big players' positions in the commodity behind a product (Crude Oil Mini → Crude Oil), if recent. */
  commodity(productKey, t = this.now()) {
    const name = { CRUDEOILM: "CRUDEOIL", SILVERM: "SILVER", SILVERMIC: "SILVER", GOLDM: "GOLD", GOLDPETAL: "GOLD", NATGASMINI: "NATURALGAS" }[productKey] ?? productKey;
    if (!this.mood || t - this.mood.time > 600000 || istDay(this.mood.time) !== istDay(t)) return null;
    return this.mood.commodities?.find(c => c.name === name && c.buildup) ?? null;
  }
}

/**
 * Market breadth through past days, from each F&O stock's 15-minute candles:
 * at every candle close, how many stocks are above / below their previous day's close.
 * `seriesByStock` = [[{ time, close }...], ...] (one array per stock).
 */
export function breadthHistory(seriesByStock, size = 15 * 60000, threshold = 20) {
  const counts = new Map(); // close time -> { up, down, total }
  for (const candles of seriesByStock) {
    let prevDay = null, prevClose = null, lastClose = null;
    for (const c of candles) {
      const d = istDay(c.time);
      if (d !== prevDay) { prevClose = lastClose; prevDay = d; }
      lastClose = c.close;
      if (!(prevClose > 0)) continue;
      const t = c.time + size, x = counts.get(t) ?? { up: 0, down: 0, total: 0 };
      x.total++; if (c.close > prevClose) x.up++; else if (c.close < prevClose) x.down++;
      counts.set(t, x);
    }
  }
  return [...counts.entries()].sort((a, b) => a[0] - b[0]).map(([time, x]) => ({ time, ...x, ...breadth([...Array(x.up).fill(1), ...Array(x.down).fill(-1), ...Array(x.total - x.up - x.down).fill(0)], threshold) }));
}

/** Split backtest trades into those the mood filter keeps and those it skips. */
export function applyMoodFilter(trades, history, threshold = 20) {
  const kept = [], skipped = [];
  let i = 0;
  const sorted = [...trades].sort((a, b) => a.entryTime - b.entryTime);
  for (const t of sorted) {
    while (i + 1 < history.length && history[i + 1].time <= t.entryTime) i++;
    const h = history[i] && history[i].time <= t.entryTime && istDay(history[i].time - 1) === istDay(t.entryTime) ? history[i] : null;
    const mood = h ? { ...h, label: h.score >= threshold ? "BULLISH" : h.score <= -threshold ? "BEARISH" : "MIXED" } : null;
    (moodBlocks(t.side, mood) ? skipped : kept).push(t);
  }
  return { kept, skipped };
}
