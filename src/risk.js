const DELTA = { ATM: 0.5, ITM1: 0.6, OTM1: 0.4 };
const round2 = n => Math.round(n * 100) / 100;
const inr = n => `₹${Math.round(n).toLocaleString("en-IN")}`;
const roundTick = (n, tick) => Math.max(tick, Math.round(Math.round(n / tick) * tick * 100) / 100);

/**
 * Turn a strategy entry into a concrete plan: how many lots to buy for the
 * money you have, and the rupee risk.
 *
 * Lots = the smaller of
 *   - by risk:  loss at the stop stays within MAX_LOSS_PER_TRADE
 *   - by money: the trade uses at most MAX_MONEY_PER_TRADE of your balance
 *   - MAX_LOTS (safety cap)
 * If even 1 lot is over your loss limit but affordable, it suggests 1 lot "carefully".
 * Option levels are estimated from the chart stop/target using an assumed delta
 * (ATM ≈ 0.5); real premiums also move with time decay and volatility.
 */
export function planTrade({ product, multiplier = product.multiplier, entry, risk: cfg, moneyness = "ATM", option = null, premium = null, day = { pnl: 0, trades: 0 }, extraSkip = [], extraCareful = [] }) {
  const stopDist = Math.abs(entry.price - entry.stop);
  const warnings = [], skip = [...extraSkip], careful = [...extraCareful];
  const maxLots = cfg.maxLots ?? 5;
  const maxMoney = cfg.capital * (cfg.maxMoneyPerTradePct ?? 100) / 100;
  const budgetForLoss = Math.max(0, cfg.maxLossPerTrade - cfg.costPerTrade);
  let plan;
  if (option) {
    const delta = DELTA[moneyness] ?? 0.5, tick = option.tickSize || 0.05, mult = multiplier;
    const base = { kind: "OPTION", action: `BUY ${option.type}`, symbol: option.symbol, token: option.token, exch: option.exch, strike: option.strike, type: option.type, expiry: option.expiry, lotSize: mult, delta };
    if (!(premium > 0)) {
      plan = { ...base, premium: null, lots: 1, qty: mult };
      warnings.push("Option premium not received yet — check it in the Angel One app before buying");
      careful.push("Check the option price in Angel One before buying.");
    } else {
      const move = delta * stopDist;
      const premiumStop = roundTick(Math.max(tick, premium - move), tick);
      const premiumTarget = roundTick(premium + move * cfg.riskReward, tick);
      const costPerLot = premium * mult, lossPerLot = (premium - premiumStop) * mult;
      const byMoney = Math.floor(maxMoney / costPerLot), byRisk = lossPerLot > 0 ? Math.floor(budgetForLoss / lossPerLot) : maxLots;
      let lots = Math.min(byMoney, byRisk, maxLots);
      if (byMoney < 1) {
        lots = 1;
        skip.push((cfg.maxMoneyPerTradePct ?? 100) < 100
          ? `One lot costs ${inr(costPerLot)} — more than ${inr(maxMoney)} (the most your rule lets one trade use out of ${cfg.capitalSource === "angel" ? `the ${inr(cfg.capital)} in your account` : inr(cfg.capital)}).`
          : `This trade costs ${inr(costPerLot)} — more than ${cfg.capitalSource === "angel" ? `the ${inr(cfg.capital)} available in your account` : `your ${inr(cfg.capital)}`}.`);
      } else if (lots < 1) lots = 1; // affordable but riskier than your limit: 1 lot, carefully
      const estLoss = round2(lossPerLot * lots + cfg.costPerTrade);
      const estProfit = round2((premiumTarget - premium) * mult * lots - cfg.costPerTrade);
      plan = { ...base, premium, premiumStop, premiumTarget, estLoss, estProfit, outlay: round2(costPerLot * lots), lotCost: round2(costPerLot),
        lots, qty: mult * lots, sizing: { byMoney, byRisk, maxLots, maxMoney: Math.round(maxMoney) } };
      if (costPerLot > cfg.capital) warnings.push(`1 lot costs ${inr(costPerLot)} in premium — more than your capital of ${inr(cfg.capital)}`);
      if (estLoss > cfg.maxLossPerTrade) warnings.push(`Estimated loss at stop ${inr(estLoss)} is above your ${inr(cfg.maxLossPerTrade)} per-trade limit`);
    }
  } else {
    const mult = multiplier, lossPerLot = stopDist * mult;
    const lots = Math.max(1, Math.min(maxLots, lossPerLot > 0 ? Math.floor(budgetForLoss / lossPerLot) : 1));
    const estLoss = round2(lossPerLot * lots + cfg.costPerTrade);
    const estProfit = round2(stopDist * cfg.riskReward * mult * lots - cfg.costPerTrade);
    plan = { kind: "FUTURES", action: entry.side === "BUY" ? "BUY FUT" : "SELL FUT", estLoss, estProfit, lots, qty: mult * lots };
    if (estLoss > cfg.maxLossPerTrade) warnings.push(`Estimated loss at stop ${inr(estLoss)} is above your ${inr(cfg.maxLossPerTrade)} per-trade limit`);
  }
  // Plain-language verdict for alerts: SKIP (a rule says no), CAREFUL (riskier than your limit) or BUY.
  if (day.pnl <= -cfg.dailyLossLimit) skip.push(`You've already lost ${inr(Math.abs(day.pnl))} today. Your rule says stop for today.`);
  if (day.trades >= cfg.maxTradesPerDay) skip.push(`You've already had ${day.trades} trades today (your limit is ${cfg.maxTradesPerDay}).`);
  if (plan.estLoss > cfg.maxLossPerTrade) careful.push(`If it goes wrong you could lose about ${inr(plan.estLoss)} (your limit is ${inr(cfg.maxLossPerTrade)}).`);
  plan.verdict = skip.length ? "SKIP" : careful.length ? "CAREFUL" : "BUY";
  plan.skip = skip; plan.careful = careful;
  if (day.pnl <= -cfg.dailyLossLimit) warnings.push(`Daily loss limit reached (${inr(Math.abs(day.pnl))} lost today) — the rules say stop for today`);
  if (day.trades >= cfg.maxTradesPerDay) warnings.push(`Already ${day.trades} trades today (limit ${cfg.maxTradesPerDay})`);
  plan.noTarget = cfg.riskReward >= 10; // "let it run": exit only by the trailing stop
  plan.capital = cfg.capital; plan.capitalSource = cfg.capitalSource;
  return { ...plan, warnings };
}
