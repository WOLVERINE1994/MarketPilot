import os from "node:os";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { totp } from "./totp.js";
import { istDay, smartApiDate } from "./time.js";

const BASE = "https://apiconnect.angelone.in";
const MASTER_URL = "https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json";

export class SmartApiError extends Error {
  constructor(message, code = "") { super(message); this.name = "SmartApiError"; this.code = code; }
}

function detectIdentity() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const nic of list ?? []) {
      if (nic.family === "IPv4" && !nic.internal) return { ip: nic.address, mac: nic.mac };
    }
  }
  return { ip: "127.0.0.1", mac: "00:00:00:00:00:00" };
}

/**
 * Minimal Angel One SmartAPI client: login, instrument master, quotes and
 * historical candles. Market data only — there is deliberately no order API.
 */
export class SmartApiClient {
  constructor(angel, { dataDir, fetchImpl = globalThis.fetch, askTotp, backoffMs = 3000, historyGapMs = 3000 } = {}) {
    this.cfg = angel;
    // Angel One rate-limits SmartAPI (historical candles allow only a few calls per second).
    this.backoffMs = backoffMs; this.historyGapMs = historyGapMs; this.historyGate = Promise.resolve();
    this.dataDir = dataDir;
    this.fetch = fetchImpl;
    this.askTotp = askTotp; // async () => "123456" when no TOTP secret is configured
    this.session = null;    // { jwt, feedToken, refreshToken, day }
    const id = detectIdentity();
    this.localIp = angel.localIp || id.ip;
    this.publicIp = angel.publicIp || id.ip;
    this.mac = angel.mac || id.mac;
  }

  get configured() { return !!(this.cfg.apiKey && this.cfg.clientCode && this.cfg.pin); }

  headers(auth = true) {
    const h = {
      "Content-Type": "application/json", Accept: "application/json",
      "X-UserType": "USER", "X-SourceID": "WEB", "X-PrivateKey": this.cfg.apiKey,
      "X-ClientLocalIP": this.localIp, "X-ClientPublicIP": this.publicIp, "X-MACAddress": this.mac,
    };
    if (auth && this.session) h.Authorization = `Bearer ${this.session.jwt}`;
    return h;
  }

  async login() {
    if (!this.configured) throw new SmartApiError("Angel One credentials missing: set ANGEL_API_KEY, ANGEL_CLIENT_CODE and ANGEL_PIN in .env");
    const code = this.cfg.totpSecret ? totp(this.cfg.totpSecret) : await this.askTotp?.();
    if (!/^\d{6}$/.test(code ?? "")) throw new SmartApiError("A 6-digit TOTP code is required to log in");
    const res = await this.fetch(`${BASE}/rest/auth/angelbroking/user/v1/loginByPassword`, {
      method: "POST", headers: this.headers(false), signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ clientcode: this.cfg.clientCode, password: this.cfg.pin, totp: code }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.status || !body.data?.jwtToken) throw new SmartApiError(`Angel One login failed: ${body?.message || res.status}`, body?.errorcode);
    this.session = { jwt: body.data.jwtToken, feedToken: body.data.feedToken, refreshToken: body.data.refreshToken, day: istDay(Date.now()) };
    return this.session;
  }

  /** Sessions end daily; log in again on a new IST day. */
  async ensureSession() {
    if (!this.session || this.session.day !== istDay(Date.now())) await this.login();
    return this.session;
  }

  async post(urlPath, payload, { retry = true, timeout = 15000, attempt = 0, method = "POST" } = {}) {
    await this.ensureSession();
    const res = await this.fetch(`${BASE}${urlPath}`, { method, headers: this.headers(), body: method === "GET" ? undefined : JSON.stringify(payload), signal: AbortSignal.timeout(timeout) });
    const body = await res.json().catch(() => null);
    const expired = res.status === 401 || ["AG8001", "AG8002", "AG8003"].includes(body?.errorcode);
    if (expired && retry) { this.session = null; return this.post(urlPath, payload, { retry: false, timeout, attempt, method }); }
    // "Too many requests" (429) or "Access denied because of exceeding access rate" (403): wait and retry.
    const limited = res.status === 429 || res.status === 403 || /too many|access rate|rate limit/i.test(body?.message ?? "");
    if (limited && attempt < 4) {
      await new Promise(r => setTimeout(r, this.backoffMs * 2 ** attempt));
      return this.post(urlPath, payload, { retry, timeout, attempt: attempt + 1, method });
    }
    if (!res.ok || !body || body.status === false) throw new SmartApiError(`SmartAPI ${urlPath} failed: ${body?.message || res.status}`, body?.errorcode);
    return body.data;
  }

  /**
   * Money available to trade, read from your Angel One account (read-only "RMS limits").
   * `net` is what you can use right now (cash + collateral − margin already in use).
   */
  async funds() {
    const data = await this.post("/rest/secure/angelbroking/user/v1/getRMS", null, { method: "GET", timeout: 10000 });
    const n = v => (v === undefined || v === null || v === "" ? null : Number(v));
    const net = n(data?.net) ?? n(data?.availablecash);
    if (!(net >= 0)) throw new SmartApiError("Angel One did not return your available funds");
    return { available: net, cash: n(data?.availablecash), used: n(data?.utiliseddebits), time: Date.now() };
  }

  /** Angel One's full instrument list, downloaded once per IST day and kept on disk. */
  async master() {
    const day = istDay(Date.now());
    if (this.masterCache?.day === day) return this.masterCache.rows;
    const file = path.join(this.dataDir, "master.json");
    try {
      const cached = JSON.parse(await readFile(file, "utf8"));
      if (cached.day === day) { this.masterCache = cached; return cached.rows; }
    } catch { /* no cache yet */ }
    const res = await this.fetch(MASTER_URL, { signal: AbortSignal.timeout(180000) });
    if (!res.ok) throw new SmartApiError(`Instrument master download failed: ${res.status}`);
    const all = await res.json();
    // Keep only what MarketPilot uses: derivatives, index rows and NSE stocks.
    const rows = all.filter(r => ["MCX", "NFO", "BFO"].includes(r.exch_seg) || r.instrumenttype === "AMXIDX" || (r.exch_seg === "NSE" && /-EQ$/.test(r.symbol)));
    await mkdir(this.dataDir, { recursive: true });
    await writeFile(file, JSON.stringify({ day, rows }));
    this.masterCache = { day, rows };
    return rows;
  }

  /** Instrument rows (futures, options, index rows) for the configured products. */
  async instruments(productKeys) {
    return (await this.master()).filter(r => productKeys.includes(r.name) && (["MCX", "NFO", "BFO"].includes(r.exch_seg) || r.instrumenttype === "AMXIDX"));
  }

  /** All F&O stocks: their NSE share and nearest stock future (for Market Mood). */
  async fnoUniverse() {
    return buildFnoUniverse(await this.master(), istDay(Date.now()));
  }

  /**
   * Angel One's OI build-up list for stock futures: "Long Built Up", "Short Built Up",
   * "Short Covering" or "Long Unwinding" (NEAR expiry).
   */
  async oiBuildup(datatype, expirytype = "NEAR") {
    const data = await this.post("/rest/secure/angelbroking/marketData/v1/OIBuildup", { expirytype, datatype }, { timeout: 10000 });
    return (data ?? []).map(r => ({ symbol: r.tradingSymbol, token: String(r.symbolToken), ltp: Number(r.ltp), pct: Number(r.percentChange), oi: Number(r.opnInterest), oiChange: Number(r.netChangeOpnInterest) }));
  }

  /** FULL quotes (LTP, depth, volume). `instruments` = [{ exch, token }]; result keyed by "EXCH|token". */
  async quotes(instruments) {
    const out = new Map();
    for (let i = 0; i < instruments.length; i += 50) {
      const exchangeTokens = {};
      for (const inst of instruments.slice(i, i + 50)) (exchangeTokens[inst.exch] ??= []).push(inst.token);
      const data = await this.post("/rest/secure/angelbroking/market/v1/quote/", { mode: "FULL", exchangeTokens }, { timeout: 8000 });
      for (const row of data?.fetched ?? []) {
        const bid = row.depth?.buy?.find(l => l.price > 0)?.price ?? null;
        const ask = row.depth?.sell?.find(l => l.price > 0)?.price ?? null;
        const exch = row.exchange, token = String(row.symbolToken);
        out.set(`${exch}|${token}`, { key: `${exch}|${token}`, exch, token, ltp: Number(row.ltp), bid, ask, volume: Number(row.tradeVolume ?? 0), oi: Number(row.opnInterest ?? 0), prevClose: Number(row.close) || null, open: Number(row.open) || null, high: Number(row.high) || null, low: Number(row.low) || null, vwap: Number(row.avgPrice) || null, time: parseFeedTime(row.exchFeedTime) ?? Date.now() });
      }
    }
    return out;
  }

  /** Space historical-candle calls at least `historyGapMs` apart, even when several are requested at once. */
  waitForHistorySlot() {
    const slot = this.historyGate.then(() => new Promise(r => setTimeout(r, this.historyGapMs)));
    const ready = this.historyGate;
    this.historyGate = slot;
    return ready;
  }

  /**
   * Historical 1-minute candles. SmartAPI allows about 30 days of ONE_MINUTE
   * data per request, so longer ranges are fetched in chunks.
   */
  async candles(inst, fromMs, toMs, interval = "ONE_MINUTE") {
    // Angel One caps days per request by candle size; stay under each cap.
    const days = { ONE_MINUTE: 25, THREE_MINUTE: 55, FIVE_MINUTE: 90, TEN_MINUTE: 90, FIFTEEN_MINUTE: 180, THIRTY_MINUTE: 180, ONE_HOUR: 380, ONE_DAY: 1900 }[interval] ?? 25;
    const chunk = days * 86400000, result = [];
    for (let start = fromMs; start < toMs; start += chunk) {
      const end = Math.min(toMs, start + chunk);
      await this.waitForHistorySlot();
      const data = await this.post("/rest/secure/angelbroking/historical/v1/getCandleData", {
        exchange: inst.exch, symboltoken: inst.token, interval, fromdate: smartApiDate(start), todate: smartApiDate(end),
      }, { timeout: 30000 });
      for (const [t, o, h, l, c, v] of data ?? []) result.push({ time: Date.parse(t), open: +o, high: +h, low: +l, close: +c, volume: +v || 0 });
    }
    const seen = new Set();
    return result.filter(c => Number.isFinite(c.time) && !seen.has(c.time) && seen.add(c.time)).sort((a, b) => a.time - b.time);
  }
}

/** F&O stock universe from instrument rows: one entry per stock with its NSE share and nearest future. */
export function buildFnoUniverse(rows, today) {
  const futs = new Map(), idx = new Map();
  const INDEX = { NFO: ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"], BFO: ["SENSEX", "BANKEX"] };
  // Big MCX contracts (where big players trade; the minis follow them).
  const COMMODITY = ["CRUDEOIL", "SILVER", "GOLD", "NATURALGAS"];
  const com = new Map();
  for (const r of rows) {
    const isCom = r.exch_seg === "MCX" && r.instrumenttype === "FUTCOM" && COMMODITY.includes(r.name);
    const isIdx = isCom || (r.instrumenttype === "FUTIDX" && INDEX[r.exch_seg]?.includes(r.name));
    if (!isIdx && (r.exch_seg !== "NFO" || r.instrumenttype !== "FUTSTK")) continue;
    const m = /^(\d{2})([A-Z]{3})(\d{4})$/.exec(r.expiry ?? "");
    if (!m) continue;
    const expiry = `${m[3]}-${String(["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"].indexOf(m[2]) + 1).padStart(2, "0")}-${m[1]}`;
    if (expiry < today) continue;
    const map = isCom ? com : isIdx ? idx : futs, cur = map.get(r.name);
    if (!cur || expiry < cur.expiry) map.set(r.name, { exch: r.exch_seg, token: String(r.token), symbol: r.symbol, expiry, lotSize: Number(r.lotsize) });
  }
  const eq = new Map(rows.filter(r => r.exch_seg === "NSE" && /-EQ$/.test(r.symbol)).map(r => [r.symbol.replace(/-EQ$/, ""), { exch: "NSE", token: String(r.token), symbol: r.symbol }]));
  return [
    ...[...idx.entries()].map(([name, fut]) => ({ name, index: true, fut })),
    ...[...com.entries()].map(([name, fut]) => ({ name, commodity: true, fut })),
    ...[...futs.entries()].filter(([name]) => eq.has(name)).map(([name, fut]) => ({ name, eq: eq.get(name), fut })).sort((a, b) => a.name.localeCompare(b.name)),
  ];
}

/** "16-Nov-2026 14:05:31" (IST) -> epoch ms. */
export function parseFeedTime(value) {
  const m = /^(\d{2})-([A-Za-z]{3})-(\d{4}) (\d{2}:\d{2}:\d{2})$/.exec(String(value ?? ""));
  if (!m) return null;
  const month = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(m[2].toLowerCase()) + 1;
  if (!month) return null;
  const ms = Date.parse(`${m[3]}-${String(month).padStart(2, "0")}-${m[1]}T${m[4]}+05:30`);
  return Number.isFinite(ms) ? ms : null;
}
