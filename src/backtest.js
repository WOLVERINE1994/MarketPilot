import { aggregate } from "./candles.js";
import { Strategy } from "./strategy.js";
import { istDay } from "./time.js";

/**
 * Replay the live strategy over historical 1-minute candles.
 * Futures P&L is exact in points. Option P&L is an ESTIMATE: futures points ×
 * delta (ATM ≈ 0.5), ignoring time decay and volatility changes, so real option
 * results are usually somewhat worse than shown.
 */
export function backtest(candles1m, { strategy, risk, product, mode = "OPTIONS", delta = 0.5 }) {
  const candles = aggregate(candles1m, strategy.timeframe);
  const costPoints = risk.costPerTrade / (product.multiplier * (mode === "OPTIONS" ? delta : 1));
  const s = new Strategy({ ...strategy, costPoints });
  const trades = [];
  for (const c of candles) {
    for (const ev of s.onCandle(c, { intrabar: true })) {
      if (ev.type !== "EXIT") continue;
      const factor = mode === "OPTIONS" ? delta : 1;
      const pnl = ev.points * factor * product.multiplier - risk.costPerTrade;
      trades.push({ side: ev.side, entryTime: ev.entryTime, exitTime: ev.time, entry: ev.entry, exit: ev.price, points: ev.points, reason: ev.reason, pnl: Math.round(pnl * 100) / 100 });
    }
  }
  return { trades, stats: stats(trades, candles), candles: candles.length };
}

/**
 * Apply your daily money rules the way you would follow them live: once a day's
 * closed trades have lost DAILY_LOSS_LIMIT, or MAX_TRADES_PER_DAY trades were
 * taken, the rest of that day's signals are skipped.
 */
export function applyDailyRules(trades, { dailyLossLimit, maxTradesPerDay }) {
  const taken = [], skipped = [];
  let day = null, pnl = 0, count = 0;
  for (const t of trades) {
    const d = istDay(t.entryTime);
    if (d !== day) { day = d; pnl = 0; count = 0; }
    if (pnl <= -dailyLossLimit || count >= maxTradesPerDay) { skipped.push(t); continue; }
    taken.push(t); pnl += t.pnl; count++;
  }
  return { taken, skipped };
}

export function stats(trades, candles = []) {
  const wins = trades.filter(t => t.pnl > 0), losses = trades.filter(t => t.pnl <= 0);
  const net = trades.reduce((a, t) => a + t.pnl, 0);
  let peak = 0, equity = 0, maxDrawdown = 0, streak = 0, worstStreak = 0;
  for (const t of trades) {
    equity += t.pnl; peak = Math.max(peak, equity); maxDrawdown = Math.max(maxDrawdown, peak - equity);
    streak = t.pnl <= 0 ? streak + 1 : 0; worstStreak = Math.max(worstStreak, streak);
  }
  const byDay = new Map();
  for (const t of trades) byDay.set(istDay(t.exitTime), (byDay.get(istDay(t.exitTime)) ?? 0) + t.pnl);
  const days = [...byDay.values()];
  const tradingDays = new Set(candles.map(c => istDay(c.time))).size || byDay.size;
  const grossWin = wins.reduce((a, t) => a + t.pnl, 0), grossLoss = -losses.reduce((a, t) => a + t.pnl, 0);
  const r = n => Math.round(n * 100) / 100;
  return {
    trades: trades.length, wins: wins.length, losses: losses.length,
    winRate: trades.length ? r((wins.length / trades.length) * 100) : null,
    net: r(net), avgWin: wins.length ? r(grossWin / wins.length) : null, avgLoss: losses.length ? r(-grossLoss / losses.length) : null,
    profitFactor: grossLoss > 0 ? r(grossWin / grossLoss) : null, expectancy: trades.length ? r(net / trades.length) : null,
    maxDrawdown: r(maxDrawdown), worstLosingStreak: worstStreak,
    tradingDays, daysWithTrades: byDay.size, greenDays: days.filter(d => d > 0).length, redDays: days.filter(d => d <= 0).length,
    bestDay: days.length ? r(Math.max(...days)) : null, worstDay: days.length ? r(Math.min(...days)) : null,
  };
}

/**
 * Try a grid of settings on the same candles. Trades are split by date into a
 * "learn" period (first ~70% of days) and a "check" period (the rest), with
 * your daily rules applied. A setting only qualifies if it made money in both
 * (which guards against picking something that was just lucky) and its worst
 * dip stays within `maxDrawdown` rupees.
 */
export function optimize(candles1m, { base, risk, product, mode, grid, learnFraction = 0.7, maxDrawdown = Infinity }) {
  const days = [...new Set(candles1m.map(c => istDay(c.time)))].sort();
  const splitDay = days[Math.floor(days.length * learnFraction)] ?? days.at(-1);
  const rows = [];
  for (const settings of grid) {
    const strategy = { ...base, ...settings };
    const { trades } = backtest(candles1m, { strategy, risk, product, mode });
    const taken = applyDailyRules(trades, risk).taken;
    const learn = stats(taken.filter(t => istDay(t.entryTime) < splitDay));
    const check = stats(taken.filter(t => istDay(t.entryTime) >= splitDay));
    const all = stats(taken);
    // Must make money in both periods AND keep the worst dip within what the account can take.
    rows.push({ settings, learn, check, all, qualifies: learn.net > 0 && check.net > 0 && learn.trades >= 15 && check.trades >= 5 && all.maxDrawdown <= maxDrawdown });
  }
  rows.sort((a, b) => (b.qualifies - a.qualifies) || (b.all.net - a.all.net));
  return { rows, splitDay, firstDay: days[0], lastDay: days.at(-1) };
}

export function defaultGrid() {
  const grid = [];
  // ORB variants: off, on, on with 2-candle confirmation.
  const orbs = [{ orbEntries: false, orbConfirm: false }, { orbEntries: true, orbConfirm: false }, { orbEntries: true, orbConfirm: true }];
  for (const timeframe of [3, 5, 10, 15]) for (const atrStop of [1, 1.5, 2]) for (const orb of orbs) {
    // Fixed targets (with and without trailing) plus "no target, let it run with a trailing stop".
    for (const riskReward of [1.5, 2, 3]) for (const trailAtr of [0, 1]) grid.push({ timeframe, atrStop, riskReward, trailAtr, ...orb, breakevenCoverCosts: true, pullbackEntries: false });
    for (const trailAtr of [1, 1.5]) grid.push({ timeframe, atrStop, riskReward: 20, trailAtr, ...orb, breakevenCoverCosts: true, pullbackEntries: false });
  }
  return grid;
}
