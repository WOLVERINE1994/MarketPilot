// Plain-language Telegram messages: what to do, in simple words. Details stay in the app.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const rupees = n => `${n < 0 ? "-" : ""}₹${Math.abs(Math.round(n)).toLocaleString("en-IN")}`;
const price = n => `₹${Number(n).toLocaleString("en-IN", { maximumFractionDigits: n >= 1000 ? 0 : 1 })}`;
const short = label => label.replace(/ 50$/, ""); // "Nifty 50" -> "Nifty"

/** "SILVERM28DEC26157000CE" -> "Silver Mini 28 Dec 1,57,000 CE" */
export function optionName(label, plan) {
  const [y, m, d] = (plan.expiry ?? "").split("-");
  const date = y ? `${Number(d)} ${MONTHS[Number(m) - 1]} ` : "";
  return `${short(label)} ${date}${Number(plan.strike).toLocaleString("en-IN")} ${plan.type}`;
}

const moodLine = (mood, side) => {
  if (!mood) return null;
  const line = `Market mood: ${mood.label === "BULLISH" ? "🟢 most stocks rising" : mood.label === "BEARISH" ? "🔴 most stocks falling" : "⚪ mixed"} (${mood.up} up, ${mood.down} down)`;
  const v = mood.verdict, want = side === "BUY" ? "CALL" : "PUT";
  if (!v?.side) return line;
  return v.side === want ? `${line}\n💰 Big money agrees: ${v.headline.toLowerCase()}` : `${line}\n⚠️ Big money is on the other side (${v.headline.toLowerCase()}). Keep it small.`;
};

const BIG = { "Long build-up": "big players are buying", "Short covering": "sellers are running away", "Short build-up": "big players are selling", "Long unwinding": "buyers are running away" };
const commodityLine = (row, side) => {
  if (!row?.buildup) return null;
  const bullish = /Long build|covering/.test(row.buildup), agree = bullish === (side === "BUY");
  return agree ? `💰 Big money agrees: in ${row.name} futures ${BIG[row.buildup]}.` : `⚠️ Big money is on the other side: in ${row.name} futures ${BIG[row.buildup]}. Keep it small.`;
};

export function entryMessage({ label, side, plan, unit, mood = null, commodityFlow = null }) {
  const up = side === "BUY", what = up ? "UP" : "DOWN";
  const name = short(label);
  if (plan.kind === "OPTION") {
    const kind = plan.type === "CE" ? "CALL (CE)" : "PUT (PE)";
    if (plan.verdict === "SKIP") {
      return [`🚫 SKIP THIS ONE — ${name}`, "", `${name} is starting to go ${what}, but:`, ...plan.skip.map(s => `• ${s}`), "", "Don't buy. No action needed."].join("\n");
    }
    const lines = [
      `${plan.verdict === "CAREFUL" ? "🟡 BUY (be careful)" : "🟢 BUY NOW"} — ${name} ${kind}`,
      `(profit if ${name} goes ${what})`, "",
      `Buy:    ${optionName(label, plan)}`,
      `Amount: ${plan.lots || 1} lot${(plan.lots || 1) > 1 ? "s" : ""} (${plan.qty ?? plan.lotSize} qty)`,
      plan.premium ? `Price:  about ${price(plan.premium)}  (total ≈ ${rupees(plan.outlay)})` : "Price:  check in Angel One",
      plan.capital ? `Sized for your ${rupees(plan.capital)}${plan.capitalSource === "angel" ? " in Angel One" : ""}: max loss about ${rupees(plan.estLoss ?? 0)}` : null,
      moodLine(mood, side),
      commodityLine(commodityFlow, side),
      "", "I'll message you when to sell.",
    ];
    lines.splice(0, lines.length, ...lines.filter(x => x !== null));
    if (plan.noTarget && plan.premiumStop) lines.push("No fixed target — I'll tell you when the move ends.", `Sell for loss at ${price(plan.premiumStop)} if it goes wrong.`);
    else if (plan.premiumTarget && plan.premiumStop) lines.push("If you want to set it yourself:", `  Sell for profit at ${price(plan.premiumTarget)}`, `  Sell for loss at  ${price(plan.premiumStop)}`);
    if (plan.careful.length) lines.push("", ...plan.careful.map(s => `⚠️ ${s}`));
    return lines.join("\n");
  }
  if (plan.kind === "FUTURES") {
    if (plan.verdict === "SKIP") return [`🚫 SKIP THIS ONE — ${name}`, "", ...plan.skip.map(s => `• ${s}`), "", "Don't trade. No action needed."].join("\n");
    return [`${plan.verdict === "CAREFUL" ? "🟡" : "🟢"} ${up ? "BUY" : "SELL"} ${name} futures — ${plan.lots || 1} lot${(plan.lots || 1) > 1 ? "s" : ""}`, `(profit if ${name} goes ${what})`, ...(commodityLine(commodityFlow, side) ? [commodityLine(commodityFlow, side)] : []), "", "I'll message you when to exit.",
      ...plan.careful.map(s => `⚠️ ${s}`)].join("\n");
  }
  return `ℹ️ ${name} is starting to go ${what}. (No option available to trade.)`;
}

const EXIT_REASONS = [
  [/^Target hit/, "✅ Target reached — take your profit."],
  [/^Trailing stop hit/, "✅ The move is ending — lock in your profit."],
  [/^Breakeven stop hit/, "Price came back to where you bought — exit now, no loss."],
  [/^Stop-loss hit/, "❌ Price went the wrong way — exit now to keep the loss small."],
  [/^Breakout failed/, "❌ The breakout didn't hold — exit now, small loss."],
  [/^Trend reversed/, "The trend turned around — exit now."],
  [/^Intraday square-off/, "⏰ Market closing soon — exit for the day."],
  [/^New day/, "Closing yesterday's trade."],
];

export function exitMessage({ trade, closed, dayPnl }) {
  const why = EXIT_REASONS.find(([re]) => re.test(closed.reason))?.[1] ?? closed.reason;
  const name = trade.optionName ?? short(trade.label);
  if (trade.verdict === "SKIP") {
    return closed.priced ? `ℹ️ Paper only: the ${short(trade.label)} trade you skipped would have ${closed.pnl >= 0 ? "made" : "lost"} ${rupees(Math.abs(closed.pnl))}.` : null;
  }
  return [
    `${closed.pnl > 0 ? "✅" : "🔔"} SELL NOW — ${name}`, "", why,
    trade.kind === "OPTION" && closed.exitPrice ? `Sell at about ${price(closed.exitPrice)} (you bought at ${price(trade.entryPrice)})` : null,
    closed.priced ? `Result: ${closed.pnl >= 0 ? "+" : ""}${rupees(closed.pnl)} after charges` : null,
    `Today so far: ${dayPnl >= 0 ? "+" : ""}${rupees(dayPnl)}`,
  ].filter(x => x !== null).join("\n");
}

/** Stop moved up (breakeven or trailing). `optionStop` = estimated premium to set as the new stop-loss. */
export function trailMessage({ trade, optionStop, kind }) {
  if (trade.verdict === "SKIP") return null;
  const name = trade.optionName ?? short(trade.label);
  const level = optionStop ? `Move your stop-loss to ${price(optionStop)}.` : "Move your stop-loss to your buying price.";
  return kind === "breakeven"
    ? `🛡️ ${name} is in profit.\n${level}\nNow this trade can't turn into a loss.`
    : `🛡️ ${name} keeps going your way.\n${level}\nThis locks in more profit.`;
}
