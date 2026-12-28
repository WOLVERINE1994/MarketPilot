import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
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
  constructor(source, { dataDir, threshold = 20, everyMs = 180000, now = () => Date.now(), commodities = false } = {}) {
    Object.assign(this, { source, dataDir, threshold, everyMs, now, commodities });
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
        const row = { name: s.name, ltp: px.ltp, pct: Math.round(pct * 100) / 100, oiPct: oiPct == null ? null : Math.round(oiPct * 10) / 10, buildup, valueCr };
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
      return this.mood;
    } finally { this.loading = false; }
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
