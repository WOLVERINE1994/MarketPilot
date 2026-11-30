import { ema, rsi, atr } from "./indicators.js";
import { hhmmToMinutes, istDay, istMinutes } from "./time.js";

const WINDOW = 300; // candles kept for indicators (EMA 50 is fully settled well within this)

/**
 * EMA-crossover trend strategy with RSI filter and ATR stop.
 *
 *  BUY  when the fast EMA crosses above the slow EMA (within the last 3 candles),
 *       the trend EMA is rising, price is at least 0.25 ATR above it (chop filter)
 *       and RSI is between 50 and 75.
 *  SELL mirror image (RSI between 25 and 50).
 *  Stop = entry ∓ ATR_STOP × ATR, target = entry ± RISK_REWARD × stop distance.
 *  Stop moves to entry once price has gone BREAKEVEN_AT_R × risk in favour
 *  (to entry + estimated costs with BREAKEVEN_COVER_COSTS, capped at 0.3 R).
 *  Exit on stop, target, opposite crossover, or the square-off time.
 *
 * Optional, off by default (compare them with `backtest --compare` first):
 *  TRAIL_ATR=k        after the breakeven move, trail the stop k × ATR behind the best price.
 *  PULLBACK_ENTRIES   in an established trend, also enter when price dips to the
 *                     slow EMA and the candle closes back beyond the fast EMA.
 *  ORB_ENTRIES        opening-range breakout: after the first ORB_MINUTES of the
 *                     session, enter once per direction per day when a candle closes
 *                     beyond that range (with the fast EMA agreeing). Built for
 *                     strong trend days that start right at the open. If a candle
 *                     closes back inside the range, the breakout has failed and the
 *                     trade is closed at once (small loss instead of the full stop).
 *  ORB_CONFIRM        require 2 consecutive closes beyond the range before entering.
 *
 * The same class drives live signals and the backtester, so backtest numbers
 * describe exactly what the live desk would have said.
 */
export class Strategy {
  constructor(cfg) {
    this.cfg = cfg;
    this.size = cfg.timeframe * 60000;
    this.candles = [];
    this.position = null;
    this.tradedCross = null; // index of the crossover already used for an entry
    this.lastExitIndex = -Infinity; // candle index of the last exit (pullback cool-down)
    this.orb = null; // today's opening range { day, high, low, complete, longDone, shortDone }
    this.ind = null;
  }

  get warmupNeeded() { return Math.max(this.cfg.emaTrend, this.cfg.emaSlow, this.cfg.rsiLength, this.cfg.atrLength) + 2; }
  get ready() { return this.candles.length >= this.warmupNeeded; }

  /** Load history without generating trades. */
  warm(candles) {
    this.candles = candles.slice(-WINDOW).map(c => ({ ...c }));
    this.compute();
  }

  compute() {
    const closes = this.candles.map(c => c.close), c = this.cfg;
    this.ind = { fast: ema(closes, c.emaFast), slow: ema(closes, c.emaSlow), trend: ema(closes, c.emaTrend), rsi: rsi(closes, c.rsiLength), atr: atr(this.candles, c.atrLength) };
  }

  /** Most recent crossover: { dir: "UP"|"DOWN", index } or null. */
  lastCross() {
    const { fast, slow } = this.ind, n = this.candles.length;
    for (let i = n - 1; i > 0 && i >= n - 30; i--) {
      if (fast[i] == null || slow[i] == null || fast[i - 1] == null || slow[i - 1] == null) break;
      if (fast[i] > slow[i] && fast[i - 1] <= slow[i - 1]) return { dir: "UP", index: i };
      if (fast[i] < slow[i] && fast[i - 1] >= slow[i - 1]) return { dir: "DOWN", index: i };
    }
    return null;
  }

  inWindow(closeTime) {
    const m = istMinutes(closeTime);
    return m >= hhmmToMinutes(this.cfg.entryStart) && m <= hhmmToMinutes(this.cfg.entryEnd);
  }
  pastSquareOff(time) { return istMinutes(time) >= hhmmToMinutes(this.cfg.squareOff); }

  exit(price, time, reason) {
    const p = this.position;
    this.position = null;
    this.lastExitIndex = this.candles.length - 1;
    const points = (price - p.entry) * (p.side === "BUY" ? 1 : -1);
    return { type: "EXIT", side: p.side, entry: p.entry, entryTime: p.time, price, time, reason, points, initialRisk: p.risk };
  }

  /** Current ATR (for trailing). */
  currentAtr() { return this.ind?.atr?.at(-1) ?? null; }

  /** Check stop/target/breakeven/trailing against a price range. Used for live ticks and backtest candles. */
  checkLevels(low, high, open, time) {
    const p = this.position;
    if (!p) return [];
    const long = p.side === "BUY", sign = long ? 1 : -1;
    // Stop first (conservative when both are touched in the same candle).
    if (long ? low <= p.stop : high >= p.stop) {
      const fill = open !== undefined && (long ? open < p.stop : open > p.stop) ? open : p.stop; // gap through stop
      const reason = p.trailing ? "Trailing stop hit" : p.protected ? "Breakeven stop hit" : "Stop-loss hit";
      return [this.exit(fill, time, reason)];
    }
    if (long ? high >= p.target : low <= p.target) {
      const fill = open !== undefined && (long ? open > p.target : open < p.target) ? open : p.target;
      return [this.exit(fill, time, "Target hit")];
    }
    const events = [];
    p.best = long ? Math.max(p.best ?? p.entry, high) : Math.min(p.best ?? p.entry, low);
    if (this.cfg.breakevenAtR > 0 && !p.protected) {
      const trigger = p.entry + sign * p.risk * this.cfg.breakevenAtR;
      if (long ? high >= trigger : low <= trigger) {
        const buffer = this.cfg.breakevenCoverCosts ? Math.min(this.cfg.costPoints || 0, 0.3 * p.risk) : 0;
        p.stop = this.roundTick(p.entry + sign * buffer);
        p.protected = true;
        events.push({ type: "TRAIL", side: p.side, stop: p.stop, time, reason: buffer > 0 ? "Stop moved to entry + costs (breakeven)" : "Stop moved to entry (breakeven)" });
      }
    }
    const atrNow = this.currentAtr();
    if (this.cfg.trailAtr > 0 && p.protected && atrNow > 0) {
      const trail = this.roundTick(p.best - sign * this.cfg.trailAtr * atrNow);
      // Only tighten, and only notify when the stop moves by at least a quarter ATR.
      if ((long ? trail > p.stop : trail < p.stop) && Math.abs(trail - p.stop) >= 0.25 * atrNow) {
        p.stop = trail; p.trailing = true;
        events.push({ type: "TRAIL", side: p.side, stop: p.stop, time, reason: "Trailing stop raised" + (long ? "" : " (lowered)") });
      }
    }
    return events;
  }

  roundTick(v) { const tick = this.cfg.tick || 0; return tick > 0 ? Math.round(v / tick) * tick : v; }

  /** Live tick. */
  onPrice(price, time) {
    if (!this.position) return [];
    if (this.pastSquareOff(time) || istDay(time) !== istDay(this.position.time)) return [this.exit(price, time, "Intraday square-off time")];
    return this.checkLevels(price, price, price, time); // live fills at the actual tick price
  }

  /**
   * A candle has closed. In backtests pass { intrabar: true } so the candle's
   * high/low are checked against stop/target before the close is evaluated.
   */
  onCandle(candle, { intrabar = false } = {}) {
    const events = [];
    const closeTime = candle.time + this.size;
    if (this.position && istDay(candle.time) !== istDay(this.position.time)) events.push(this.exit(candle.open, candle.time, "New day: position closed at open"));
    if (intrabar && this.position) events.push(...this.checkLevels(candle.low, candle.high, candle.open, closeTime));
    this.candles.push({ ...candle });
    if (this.candles.length > WINDOW) {
      this.candles.shift();
      if (this.tradedCross !== null) this.tradedCross--; // keep the used-crossover index aligned
    }
    this.compute();
    this.trackOpeningRange(candle);
    if (!this.ready) return events;
    const i = this.candles.length - 1, { fast, slow, trend, rsi: r, atr: a } = this.ind, price = candle.close;

    if (this.position) {
      const p = this.position;
      const against = p.side === "BUY" ? fast[i] < slow[i] : fast[i] > slow[i];
      // Failed breakout: a candle closes back inside the opening range → get out with a small loss.
      const failed = p.kind === "ORB" && (p.side === "BUY" ? price < p.orbHigh : price > p.orbLow);
      if (this.pastSquareOff(closeTime)) events.push(this.exit(price, closeTime, "Intraday square-off time"));
      else if (failed) events.push(this.exit(price, closeTime, "Breakout failed — price back inside the opening range"));
      else if (against) events.push(this.exit(price, closeTime, "Trend reversed (EMA crossover against the trade)"));
      return events;
    }

    if (!this.inWindow(closeTime) || !(a[i] > 0)) return events;
    // Chop filter: the trend EMA must slope the same way and price must be clearly beyond it.
    const slope = trend[i] - trend[i - 5], clear = 0.25 * a[i];
    const cross = this.lastCross();
    let side = null, why = "";
    if (cross && i - cross.index <= 2 && this.tradedCross !== cross.index) {
      const long = cross.dir === "UP" && price > trend[i] + clear && slope > 0 && r[i] > 50 && r[i] < 75;
      const short = cross.dir === "DOWN" && price < trend[i] - clear && slope < 0 && r[i] < 50 && r[i] > 25;
      if (long || short) {
        side = long ? "BUY" : "SELL"; this.tradedCross = cross.index;
        why = `EMA ${this.cfg.emaFast} crossed ${long ? "above" : "below"} EMA ${this.cfg.emaSlow}; price ${long ? "above" : "below"} EMA ${this.cfg.emaTrend}`;
      }
    }
    if (!side && this.cfg.pullbackEntries && i - this.lastExitIndex > 2) {
      // Established trend + dip to the slow EMA + candle closing back beyond the fast EMA.
      const prev = this.candles[i - 1], near = 0.1 * a[i];
      const up = fast[i] > slow[i] && slow[i] > trend[i] && slope > 0 && prev.low <= slow[i - 1] + near && price > fast[i] && price > candle.open && r[i] > 45 && r[i] < 70;
      const down = fast[i] < slow[i] && slow[i] < trend[i] && slope < 0 && prev.high >= slow[i - 1] - near && price < fast[i] && price < candle.open && r[i] < 55 && r[i] > 30;
      if (up || down) { side = up ? "BUY" : "SELL"; why = `Pullback to EMA ${this.cfg.emaSlow} in ${up ? "an uptrend" : "a downtrend"}, resumed`; }
    }
    const o = this.orb;
    let kind = side ? "TREND" : null;
    if (this.cfg.orbEntries && o?.complete && o.day === istDay(candle.time)) {
      const margin = 0.1 * a[i];
      // Count consecutive closes beyond the range (for the optional 2-candle confirmation).
      o.aboveRun = price > o.high + margin ? (o.aboveRun || 0) + 1 : 0;
      o.belowRun = price < o.low - margin ? (o.belowRun || 0) + 1 : 0;
      const need = this.cfg.orbConfirm ? 2 : 1;
      if (!side && !o.longDone && o.aboveRun >= need && fast[i] > slow[i] && candle.close > candle.open) {
        side = "BUY"; kind = "ORB"; o.longDone = true;
        why = `Broke above the opening range (${o.high.toFixed(2)})${need > 1 ? ", confirmed by 2 candles" : ""} — strong-day breakout`;
      } else if (!side && !o.shortDone && o.belowRun >= need && fast[i] < slow[i] && candle.close < candle.open) {
        side = "SELL"; kind = "ORB"; o.shortDone = true;
        why = `Broke below the opening range (${o.low.toFixed(2)})${need > 1 ? ", confirmed by 2 candles" : ""} — strong-day breakdown`;
      }
    }
    if (!side) return events;
    const sign = side === "BUY" ? 1 : -1;
    const stop = this.roundTick(price - sign * this.cfg.atrStop * a[i]), risk = Math.abs(price - stop);
    if (!(risk > 0)) return events;
    this.position = { side, entry: price, stop, target: this.roundTick(price + sign * risk * this.cfg.riskReward), risk, time: closeTime, kind };
    if (kind === "ORB") { this.position.orbHigh = o.high; this.position.orbLow = o.low; }
    events.push({ type: "ENTRY", side, price, stop: this.position.stop, target: this.position.target, risk, time: closeTime,
      reason: `${why}; RSI ${r[i].toFixed(1)}; ATR ${a[i].toFixed(2)}` });
    return events;
  }

  /** Build today's opening range from the candles of the first ORB_MINUTES after the market opens. */
  trackOpeningRange(candle) {
    if (!this.cfg.orbEntries) return;
    const day = istDay(candle.time), open = hhmmToMinutes(this.cfg.marketOpen || "09:15"), end = open + (this.cfg.orbMinutes || 15);
    if (!this.orb || this.orb.day !== day) this.orb = { day, high: -Infinity, low: Infinity, complete: false, longDone: false, shortDone: false };
    const start = istMinutes(candle.time), finish = start + this.cfg.timeframe;
    if (start >= open && start < end) { this.orb.high = Math.max(this.orb.high, candle.high); this.orb.low = Math.min(this.orb.low, candle.low); }
    if (finish >= end && this.orb.high > -Infinity) this.orb.complete = true;
  }

  /** Human-readable view of the current setup for the dashboard. */
  status() {
    if (!this.ind || !this.ready) return { ready: false, trend: "WARMING UP", note: `Loading history: ${this.candles.length}/${this.warmupNeeded} candles` };
    const i = this.candles.length - 1, { fast, slow, trend, rsi: r, atr: a } = this.ind, price = this.candles[i].close;
    const up = fast[i] > slow[i] && price > trend[i], down = fast[i] < slow[i] && price < trend[i];
    const t = up ? "UPTREND" : down ? "DOWNTREND" : "SIDEWAYS";
    let note;
    if (this.position) note = `In ${this.position.side === "BUY" ? "long" : "short"} trade — watching ${this.cfg.riskReward >= 10 ? "the trailing stop" : "stop and target"}`;
    else if (up) note = r[i] >= 75 ? "Uptrend but overbought (RSI ≥ 75) — no fresh buy" : `Uptrend — waiting for a fresh EMA crossover${this.cfg.pullbackEntries ? " or a pullback" : ""} to buy`;
    else if (down) note = r[i] <= 25 ? "Downtrend but oversold (RSI ≤ 25) — no fresh sell" : `Downtrend — waiting for a fresh EMA crossover${this.cfg.pullbackEntries ? " or a pullback" : ""} to sell`;
    else note = "No clear trend — waiting";
    return { ready: true, trend: t, note, emaFast: fast[i], emaSlow: slow[i], emaTrend: trend[i], rsi: r[i], atr: a[i], price };
  }
}
