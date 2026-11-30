// Checks which ways of loading past candles Angel One allows for a product.
// Usage:  node src/diagnose-history.js SENSEX
import { loadEnv, readConfig, PRODUCTS } from "./config.js";
import { SmartApiClient } from "./smartapi.js";
import { selectContracts, parseInstruments } from "./contracts.js";
import { istDay, smartApiDate } from "./time.js";

loadEnv();
const config = readConfig();
const key = (process.argv[2] || "SENSEX").toUpperCase();
const product = PRODUCTS[key];
if (!product) { console.log(`Unknown product ${key}`); process.exit(1); }

const client = new SmartApiClient(config.angel, { dataDir: config.dataDir, backoffMs: 1500 });
await client.login();
const rows = await client.instruments([key]);
const { underlying } = selectContracts(rows, product, istDay(Date.now()), { skipExpiryDay: config.skipExpiryDay });
const futures = rows.filter(r => r.name === key && /^FUT/.test(r.instrumenttype)).sort((a, b) => (a.expiry > b.expiry ? 1 : -1));
const fut = futures[0];
console.log(`${product.label}: index row ${underlying ? `${underlying.exch} ${underlying.token} "${underlying.symbol}"` : "NOT FOUND"}; nearest future ${fut ? `${fut.exch_seg} ${fut.token} ${fut.symbol}` : "none"}`);

const tries = [];
if (underlying) for (const interval of ["ONE_MINUTE", "FIVE_MINUTE"]) tries.push([`index ${underlying.exch} ${interval}`, underlying.exch, underlying.token, interval]);
if (fut) tries.push([`future ${fut.exch_seg} ONE_MINUTE`, fut.exch_seg, String(fut.token), "ONE_MINUTE"]);
tries.push(["Nifty index NSE ONE_MINUTE (for comparison)", "NSE", "99926000", "ONE_MINUTE"]);

const to = Date.now(), from = to - 2 * 86400000;
for (const [label, exchange, symboltoken, interval] of tries) {
  await new Promise(r => setTimeout(r, 1500));
  await client.ensureSession();
  const res = await fetch("https://apiconnect.angelone.in/rest/secure/angelbroking/historical/v1/getCandleData", {
    method: "POST", headers: client.headers(),
    body: JSON.stringify({ exchange, symboltoken, interval, fromdate: smartApiDate(from), todate: smartApiDate(to) }),
  });
  const text = await res.text();
  let msg = text.slice(0, 160).replace(/\s+/g, " ");
  try { const j = JSON.parse(text); msg = j.status ? `OK, ${j.data?.length ?? 0} candles` : `${j.message} ${j.errorcode ?? ""}`; } catch { /* not JSON */ }
  console.log(`${res.ok && msg.startsWith("OK") ? "✅" : "❌"} ${label}: HTTP ${res.status} — ${msg}`);
}
