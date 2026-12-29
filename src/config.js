import { shieldRules } from "./shield.js";
import { existsSync } from "node:fs";
import path from "node:path";

/**
 * Instruments this desk understands.
 *
 * COMMODITY (MCX): direction from the futures chart; `multiplier` is rupees of
 * P&L per one-rupee move for one lot (Crude Mini 10 barrels, Silver Mini 5 kg).
 *
 * INDEX (NSE/BSE): direction from the spot index; trades are CE/PE buys. The
 * lot size (= multiplier) is read from each option contract in Angel One's
 * instrument list, because exchanges revise index lot sizes regularly.
 * `spotToken` is the usual Angel One index token, used only if the instrument
 * list doesn't contain the index row.
 */
export const PRODUCTS = {
  CRUDEOILM: { key: "CRUDEOILM", label: "Crude Oil Mini", kind: "COMMODITY", exch: "MCX", optionExch: "MCX", unit: "barrel", lot: 10, multiplier: 10, futures: true, options: true },
  // Silver Mini futures need ~₹1.5 lakh margin, so the futures chart is the
  // direction reference and trades are CE/PE buys.
  SILVERM: { key: "SILVERM", label: "Silver Mini", kind: "COMMODITY", exch: "MCX", optionExch: "MCX", unit: "kg", lot: 5, multiplier: 5, futures: false, options: true },
  NIFTY: { key: "NIFTY", label: "Nifty 50", kind: "INDEX", exch: "NSE", optionExch: "NFO", spotToken: "99926000", futures: false, options: true },
  BANKNIFTY: { key: "BANKNIFTY", label: "Bank Nifty", kind: "INDEX", exch: "NSE", optionExch: "NFO", spotToken: "99926009", futures: false, options: true },
  FINNIFTY: { key: "FINNIFTY", label: "Fin Nifty", kind: "INDEX", exch: "NSE", optionExch: "NFO", spotToken: "99926037", futures: false, options: true },
  MIDCPNIFTY: { key: "MIDCPNIFTY", label: "Midcap Nifty", kind: "INDEX", exch: "NSE", optionExch: "NFO", spotToken: "99926074", futures: false, options: true },
  SENSEX: { key: "SENSEX", label: "Sensex", kind: "INDEX", exch: "BSE", optionExch: "BFO", spotToken: "99919000", futures: false, options: true },
  BANKEX: { key: "BANKEX", label: "Bankex", kind: "INDEX", exch: "BSE", optionExch: "BFO", spotToken: "99919012", futures: false, options: true },
};

const num = (value, fallback) => {
  const n = Number(value);
  return value !== undefined && value !== "" && Number.isFinite(n) ? n : fallback;
};
/** "2%" -> 2, "620" -> null (fixed rupees), unset -> default percent. */
const pct = (value, fallback) => {
  const v = (value ?? "").trim();
  if (v === "") return fallback;
  const m = /^(\d+(?:\.\d+)?)\s*%$/.exec(v);
  return m ? Number(m[1]) : null;
};
const time = (value, fallback) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(value ?? "") ? value : fallback);

export function loadEnv(file = path.join(process.cwd(), ".env")) {
  if (existsSync(file)) process.loadEnvFile(file);
}

/**
 * Per-instrument strategy settings, e.g. SENSEX_TIMEFRAME=15, SENSEX_ATR_STOP=1,
 * SENSEX_RISK_REWARD=3, SENSEX_TRAIL_ATR=1, SENSEX_BREAKEVEN_COVER_COSTS=true,
 * SENSEX_PULLBACK_ENTRIES=false. Unset values use the general settings.
 */
export function productOverrides(env, key) {
  const o = {}, n = v => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined), b = v => (v === undefined || v === "" ? undefined : /^(1|true|yes)$/i.test(v));
  const set = (k, v) => { if (v !== undefined) o[k] = v; };
  const tf = n(env[`${key}_TIMEFRAME`]);
  set("timeframe", tf !== undefined ? Math.max(1, Math.round(tf)) : undefined);
  set("atrStop", n(env[`${key}_ATR_STOP`]));
  set("riskReward", n(env[`${key}_RISK_REWARD`]));
  set("trailAtr", n(env[`${key}_TRAIL_ATR`]));
  set("breakevenAtR", n(env[`${key}_BREAKEVEN_AT_R`]));
  set("breakevenCoverCosts", b(env[`${key}_BREAKEVEN_COVER_COSTS`]));
  set("pullbackEntries", b(env[`${key}_PULLBACK_ENTRIES`]));
  set("orbEntries", b(env[`${key}_ORB_ENTRIES`]));
  set("orbMinutes", n(env[`${key}_ORB_MINUTES`]));
  set("orbConfirm", b(env[`${key}_ORB_CONFIRM`]));
  return o;
}

/** Turn the risk rules into rupee amounts for the money you have now. */
export function resolveRisk(risk, liveCapital = null) {
  const capital = risk.capitalAuto && liveCapital > 0 ? liveCapital : risk.capital;
  const of = p => Math.round((capital * p) / 100);
  return {
    ...risk, capital, capitalSource: risk.capitalAuto && liveCapital > 0 ? "angel" : "settings",
    maxLossPerTrade: risk.maxLossPerTradePct !== null ? of(risk.maxLossPerTradePct) : risk.maxLossPerTrade,
    dailyLossLimit: risk.dailyLossLimitPct !== null ? of(risk.dailyLossLimitPct) : risk.dailyLossLimit,
  };
}

export function readConfig(env = process.env) {
  const cfg = buildConfig(env);
  cfg.risk = resolveRisk(cfg.riskRules); // rupee limits for the CAPITAL in settings; the desk re-resolves with your live balance
  return cfg;
}

function buildConfig(env) {
  const products = (env.PRODUCTS || "CRUDEOILM,SILVERM,NIFTY,BANKNIFTY,SENSEX").split(",").map(s => s.trim().toUpperCase()).filter(k => PRODUCTS[k]);
  return {
    angel: {
      apiKey: env.ANGEL_API_KEY?.trim() || "",
      clientCode: env.ANGEL_CLIENT_CODE?.trim() || "",
      pin: env.ANGEL_PIN?.trim() || "",
      totpSecret: env.ANGEL_TOTP_SECRET?.replace(/\s+/g, "") || "",
      localIp: env.ANGEL_CLIENT_LOCAL_IP?.trim() || "",
      publicIp: env.ANGEL_CLIENT_PUBLIC_IP?.trim() || "",
      mac: env.ANGEL_MAC_ADDRESS?.trim() || "",
    },
    riskRules: {
      // CAPITAL=auto reads your available money from Angel One; a number fixes it.
      capitalAuto: !/^\d/.test((env.CAPITAL ?? "auto").trim()),
      capital: num(env.CAPITAL, num(env.CAPITAL_FALLBACK, 31000)),
      // "2%" = percent of your money; a plain number = fixed rupees.
      maxLossPerTradePct: pct(env.MAX_LOSS_PER_TRADE, 2),
      maxLossPerTrade: pct(env.MAX_LOSS_PER_TRADE, 2) === null ? num(env.MAX_LOSS_PER_TRADE, 620) : null,
      // The most one trade may use (premium paid), as a percent of your money; and a lot cap.
      maxMoneyPerTradePct: pct(env.MAX_MONEY_PER_TRADE, 50) ?? 50,
      maxLots: Math.max(1, Math.round(num(env.MAX_LOTS, 5))),
      dailyLossLimitPct: pct(env.DAILY_LOSS_LIMIT, 5),
      dailyLossLimit: pct(env.DAILY_LOSS_LIMIT, 5) === null ? num(env.DAILY_LOSS_LIMIT, 1500) : null,
      maxTradesPerDay: num(env.MAX_TRADES_PER_DAY, 4),
      costPerTrade: num(env.COST_PER_TRADE, 60),
    },
    strategy: {
      timeframe: Math.max(1, Math.round(num(env.TIMEFRAME, 5))),
      emaFast: num(env.EMA_FAST, 9),
      emaSlow: num(env.EMA_SLOW, 21),
      emaTrend: num(env.EMA_TREND, 50),
      rsiLength: num(env.RSI_LENGTH, 14),
      atrLength: num(env.ATR_LENGTH, 14),
      atrStop: num(env.ATR_STOP, 1.5),
      riskReward: num(env.RISK_REWARD, 2),
      breakevenAtR: num(env.BREAKEVEN_AT_R, 1),
      breakevenCoverCosts: /^(1|true|yes)$/i.test(env.BREAKEVEN_COVER_COSTS ?? ""),
      trailAtr: num(env.TRAIL_ATR, 0),
      pullbackEntries: /^(1|true|yes)$/i.test(env.PULLBACK_ENTRIES ?? ""),
      orbEntries: /^(1|true|yes)$/i.test(env.ORB_ENTRIES ?? ""),
      orbMinutes: num(env.ORB_MINUTES, 15),
      orbConfirm: /^(1|true|yes)$/i.test(env.ORB_CONFIRM ?? ""),
      marketOpen: "09:00", // MCX
      // MCX commodity session (IST)
      entryStart: time(env.ENTRY_START, "09:15"),
      entryEnd: time(env.ENTRY_END, "22:45"),
      squareOff: time(env.SQUARE_OFF, "23:15"),
    },
    // NSE/BSE index session (IST): skip the opening 15 minutes, no new entries in the last 45, square off 15:15.
    indexSession: {
      marketOpen: "09:15",
      entryStart: time(env.INDEX_ENTRY_START, "09:30"),
      entryEnd: time(env.INDEX_ENTRY_END, "14:45"),
      squareOff: time(env.INDEX_SQUARE_OFF, "15:15"),
    },
    // Skip options on their expiry day (default): expiry-day premiums decay extremely fast.
    skipExpiryDay: !/^(0|false|no)$/i.test(env.SKIP_EXPIRY_DAY ?? ""),
    // Market Mood (all F&O stocks): shown on the dashboard; MOOD_FILTER=true also skips index
    // alerts that go against it (a CALL when most stocks fall, a PUT when most rise).
    shield: shieldRules(env),
    marketMood: !/^(0|false|no)$/i.test(env.MARKET_MOOD ?? ""),
    moodFilter: /^(1|true|yes)$/i.test(env.MOOD_FILTER ?? ""),
    moodThreshold: num(env.MOOD_THRESHOLD, 20),
    // End-of-day paper report to Telegram (IST). Empty = off.
    dailyReport: env.DAILY_REPORT === "" ? "" : time(env.DAILY_REPORT, "23:20"),
    // Crude can be traded as Mini futures or as CE/PE; silver is always CE/PE.
    crudeTrade: (env.CRUDE_TRADE || "OPTIONS").toUpperCase() === "FUTURES" ? "FUTURES" : "OPTIONS",
    optionStrike: ["ATM", "ITM1", "OTM1"].includes((env.OPTION_STRIKE || "").toUpperCase()) ? env.OPTION_STRIKE.toUpperCase() : "ATM",
    products,
    productStrategy: Object.fromEntries(Object.keys(PRODUCTS).map(k => [k, productOverrides(env, k)])),
    telegram: { token: env.TELEGRAM_BOT_TOKEN?.trim() || "", chatId: env.TELEGRAM_CHAT_ID?.trim() || "" },
    server: { port: num(env.PORT, 3100), host: env.HOST?.trim() || "127.0.0.1", password: env.DASHBOARD_PASSWORD || "" },
    dataDir: env.MARKETPILOT_DATA_DIR || path.join(process.cwd(), "data"),
  };
}
