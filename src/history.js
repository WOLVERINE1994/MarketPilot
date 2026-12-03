import { istDay, istClock } from "./time.js";

const rupees = n => `${n < 0 ? "-" : ""}₹${Math.abs(Math.round(n)).toLocaleString("en-IN")}`;

/** Trades you could take (alerts marked SKIP are paper-only information). */
export const isTaken = t => t.verdict !== "SKIP";

/**
 * One line per trading day (newest first). Results and the running total count
 * only trades you could take; skipped alerts are counted separately for information.
 */
export function summarizeDays(closed) {
  const days = new Map();
  for (const t of closed) {
    const d = istDay(t.exitTime);
    if (!days.has(d)) days.set(d, { day: d, trades: 0, wins: 0, pnl: 0, skipped: 0, skippedPnl: 0, products: {} });
    const s = days.get(d);
    if (!isTaken(t)) { s.skipped++; s.skippedPnl += t.pnl; continue; }
    s.trades++; s.pnl += t.pnl; if (t.pnl > 0) s.wins++;
    const p = (s.products[t.label] ??= { trades: 0, pnl: 0 });
    p.trades++; p.pnl += t.pnl;
  }
  let running = 0;
  const list = [...days.values()].sort((a, b) => a.day.localeCompare(b.day)).map(s => {
    running += s.pnl;
    return { ...s, pnl: Math.round(s.pnl * 100) / 100, skippedPnl: Math.round(s.skippedPnl * 100) / 100, winRate: s.trades ? Math.round((s.wins / s.trades) * 100) : 0, total: Math.round(running * 100) / 100 };
  });
  return list.reverse();
}

export const tradesOfDay = (closed, day) => closed.filter(t => istDay(t.exitTime) === day);

export function tradesCsv(trades) {
  const head = ["date", "entry_time", "exit_time", "instrument", "kind", "side", "symbol", "entry", "exit", "pnl_after_costs", "reason", "taken"];
  const esc = v => `"${String(v ?? "").replaceAll('"', '""')}"`;
  return [head.join(","), ...trades.map(t => [istDay(t.entryTime), istClock(t.entryTime), istClock(t.exitTime), t.label, t.kind, t.side, t.symbol, t.entryPrice, t.exitPrice, t.pnl, t.reason, isTaken(t) ? "yes" : "skipped"].map(esc).join(","))].join("\n");
}

/** Plain-language end-of-day report for Telegram. */
export function dayReport(closed, day) {
  const trades = tradesOfDay(closed, day);
  if (!trades.length) return null;
  const summary = summarizeDays(closed);
  const today = summary.find(s => s.day === day);
  const lines = [`📊 MarketPilot paper results — ${day}`, ""];
  if (today.trades) {
    lines.push(`Trades you could take: ${today.trades} (${today.wins} won, ${today.trades - today.wins} lost)`, `Day result: ${rupees(today.pnl)} (after charges)`, "");
    for (const [label, p] of Object.entries(today.products).sort((a, b) => b[1].pnl - a[1].pnl)) lines.push(`${p.pnl >= 0 ? "🟢" : "🔴"} ${label}: ${p.trades} trade${p.trades > 1 ? "s" : ""}, ${rupees(p.pnl)}`);
  } else lines.push("No trades you could take today.");
  if (today.skipped) lines.push("", `Skipped alerts (info only): ${today.skipped}, would have been ${rupees(today.skippedPnl)}`);
  lines.push("", `Running total since ${summary.at(-1).day}: ${rupees(today.total)} over ${summary.length} day${summary.length > 1 ? "s" : ""}`);
  return lines.join("\n");
}
