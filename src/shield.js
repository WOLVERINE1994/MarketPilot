/**
 * Safety Shield: the rules that keep one bad day or one bad week from wiping out your account.
 * The same function decides live alerts and backtests, so the backtest shows what the rules would
 * have done to your past results.
 *
 *   1. Two losses in a row today → stop for today (the market isn't matching the strategy today).
 *   2. Week's loss reaches WEEKLY_LOSS_LIMIT (10%) → stop until Monday.
 *   3. Profit protection: once you're up PROFIT_LOCK (3%) today, later trades use 1 lot only,
 *      and if you give back half of the day's best profit, stop and keep the rest.
 *   4. Auto-pause: an instrument whose last 15 alerts lost money (on paper, taken or not) gets
 *      its alerts marked SKIP until it starts making money again.
 *   5. News: no index trades on NEWS_DAYS (Budget, RBI policy…), no crude trades in the 30 minutes
 *      around the weekly US crude stock report (Wednesday 8 pm / 9 pm IST).
 */
import { istDay, istMinutes } from "./time.js";

const inr = n => `₹${Math.round(Math.abs(n)).toLocaleString("en-IN")}`;
const num = (v, d) => (v === undefined || v === "" || !Number.isFinite(Number(String(v).replace("%", "")))) ? d : Number(String(v).replace("%", ""));
const ok = t => Number.isFinite(t.pnl) && t.priced !== false; // unpriced paper trades tell us nothing
const yes = (v, d) => (v === undefined || v === "" ? d : /^(1|true|yes|on)$/i.test(v));

export function shieldRules(env = {}) {
  return {
    on: yes(env.SAFETY_SHIELD, true),
    lossesInRow: Math.max(0, Math.round(num(env.MAX_LOSSES_IN_ROW, 2))),
    weeklyLossPct: num(env.WEEKLY_LOSS_LIMIT, 10),
    profitLockPct: num(env.PROFIT_LOCK, 3),
    giveBackPct: num(env.PROFIT_GIVE_BACK, 50),
    autoPause: yes(env.AUTO_PAUSE, true),
    proofTrades: Math.max(3, Math.round(num(env.AUTO_PAUSE_TRADES, 15))),
    proofMin: 8,
    newsDays: (env.NEWS_DAYS ?? "2027-02-01").split(",").map(s => s.trim()).filter(s => /^\d{4}-\d{2}-\d{2}$/.test(s)),
    crudeReport: yes(env.CRUDE_REPORT_BLOCK, true),
  };
}

/** Monday of the IST week, as YYYY-MM-DD. */
export function istWeek(ms) {
  const d = new Date(`${istDay(ms)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

/** US daylight saving (2nd Sunday of March → 1st Sunday of November). */
function usDst(day) {
  const y = Number(day.slice(0, 4));
  const nthSunday = (month, n) => { const d = new Date(Date.UTC(y, month, 1)); const first = (7 - d.getUTCDay()) % 7 + 1; return Date.UTC(y, month, first + (n - 1) * 7); };
  const t = Date.parse(`${day}T00:00:00Z`);
  return t >= nthSunday(2, 2) && t < nthSunday(10, 1);
}

/** Minutes (IST) of the weekly US crude stock report (EIA, Wednesday 10:30 New York time), or null. */
export function crudeReportMinute(ms) {
  const day = istDay(ms);
  if (new Date(`${day}T00:00:00Z`).getUTCDay() !== 3) return null;
  return usDst(day) ? 20 * 60 : 21 * 60;
}

/**
 * Should this new alert be taken? history = closed paper trades so far (any order), each with
 * { product, verdict, pnl, entryTime, exitTime }. Trades marked SKIP count only for auto-pause.
 */
export function shieldCheck({ productKey, kind, time, history, capital, rules }) {
  const out = { skip: [], careful: [], maxLots: null };
  if (!rules?.on) return out;
  const day = istDay(time), week = istWeek(time);
  const counted = history.filter(t => t.verdict !== "SKIP" && t.exitTime <= time && ok(t)).sort((a, b) => a.exitTime - b.exitTime);
  const today = counted.filter(t => istDay(t.exitTime) === day);

  // 1. Losing streak today
  if (rules.lossesInRow > 0 && today.length >= rules.lossesInRow && today.slice(-rules.lossesInRow).every(t => t.pnl < 0))
    out.skip.push(`${rules.lossesInRow} losses in a row today. The market isn't matching the plan today. Stop now and come back tomorrow.`);

  // 2. Weekly loss limit
  const weekPnl = counted.filter(t => istWeek(t.exitTime) === week).reduce((a, t) => a + t.pnl, 0);
  if (rules.weeklyLossPct > 0 && capital > 0 && weekPnl <= -(capital * rules.weeklyLossPct) / 100)
    out.skip.push(`You've lost ${inr(weekPnl)} this week (your weekly limit is ${rules.weeklyLossPct}%). Rest until Monday to protect your money.`);

  // 3. Profit protection
  if (rules.profitLockPct > 0 && capital > 0) {
    let pnl = 0, peak = 0;
    for (const t of today) { pnl += t.pnl; peak = Math.max(peak, pnl); }
    const lock = (capital * rules.profitLockPct) / 100;
    if (peak >= lock && pnl <= peak * (1 - rules.giveBackPct / 100))
      out.skip.push(`You were up ${inr(peak)} today and gave back ${inr(peak - pnl)}. Stop now and keep the ${pnl > 0 ? inr(pnl) + " profit" : "rest"}.`);
    else if (pnl >= lock) { out.careful.push(`You're already up ${inr(pnl)} today. Take 1 lot only, so today stays a profit day.`); out.maxLots = 1; }
  }

  // 4. Auto-pause an instrument that has stopped working
  if (rules.autoPause) {
    const mine = history.filter(t => t.product === productKey && t.exitTime <= time && ok(t)).sort((a, b) => a.exitTime - b.exitTime).slice(-rules.proofTrades);
    const net = mine.reduce((a, t) => a + t.pnl, 0);
    if (mine.length >= rules.proofMin && net < 0)
      out.skip.push(`This one's last ${mine.length} alerts lost ${inr(net)} in total. Paused until it starts making money again (I keep checking on paper).`);
  }

  // 5. News
  if (kind === "INDEX" && rules.newsDays.includes(day)) out.skip.push("Big news day (Budget / RBI policy). Prices jump wildly today, so no index trades.");
  if (rules.crudeReport && /^CRUDE/.test(productKey)) {
    const at = crudeReportMinute(time), m = istMinutes(time);
    if (at !== null && m >= at - 30 && m <= at + 30) out.skip.push(`US crude stock report comes out at ${at === 1200 ? "8:00" : "9:00"} pm. Crude jumps wildly around it, so no crude trade from 30 min before to 30 min after.`);
  }
  return out;
}

/** The shield's state right now, for the dashboard. */
export function shieldStatus({ history, capital, rules, time, products }) {
  const checks = products.map(p => ({ key: p.key, label: p.label, ...shieldCheck({ productKey: p.key, kind: p.kind, time, history, capital, rules }) }));
  const counted = history.filter(t => t.verdict !== "SKIP" && ok(t));
  const week = istWeek(time), day = istDay(time);
  const weekPnl = Math.round(counted.filter(t => istWeek(t.exitTime) === week).reduce((a, t) => a + t.pnl, 0));
  const dayPnl = Math.round(counted.filter(t => istDay(t.exitTime) === day).reduce((a, t) => a + t.pnl, 0));
  const report = products.map(p => {
    const mine = history.filter(t => t.product === p.key && ok(t)).sort((a, b) => a.exitTime - b.exitTime).slice(-rules.proofTrades);
    const net = Math.round(mine.reduce((a, t) => a + t.pnl, 0)), wins = mine.filter(t => t.pnl > 0).length;
    return { key: p.key, label: p.label, trades: mine.length, net, winRate: mine.length ? Math.round((wins / mine.length) * 100) : null,
      state: mine.length < rules.proofMin ? "LEARNING" : net >= 0 ? "WORKING" : "PAUSED" };
  });
  return { on: rules.on, rules, dayPnl, weekPnl, weekLimit: Math.round((capital * rules.weeklyLossPct) / 100), capital, checks, report };
}

/**
 * Backtest: apply the shield to a list of trades (in time order). A trade it stops is kept in the
 * history as paper-only (verdict SKIP), the same as live, so auto-pause can switch back on.
 */
export function applyShield(trades, { capital, rules, productKey, kind }) {
  const history = [], taken = [], skipped = [];
  for (const t of trades) {
    const c = shieldCheck({ productKey, kind, time: t.entryTime, history, capital, rules });
    let tr = t;
    if (c.skip.length) { skipped.push(t); history.push({ ...t, product: productKey, verdict: "SKIP" }); continue; }
    if (c.maxLots && t.lots > c.maxLots) {
      const per = (t.pnl + (t.cost ?? 0)) / t.lots; // gross P&L per lot
      tr = { ...t, lots: c.maxLots, pnl: per * c.maxLots - (t.cost ?? 0) };
    }
    taken.push(tr); history.push({ ...tr, product: productKey, verdict: "BUY" });
  }
  return { taken, skipped };
}
