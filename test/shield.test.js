import { test } from "node:test";
import assert from "node:assert/strict";
import { shieldRules, shieldCheck, shieldStatus, applyShield, istWeek, crudeReportMinute } from "../src/shield.js";
import { istToMs } from "../src/time.js";

const rules = shieldRules({});
const at = (day, hhmm) => istToMs(day, hhmm);
const tr = (product, pnl, exit, verdict = "BUY") => ({ product, pnl, verdict, entryTime: exit - 1800000, exitTime: exit });
const check = (history, time, productKey = "NIFTY", kind = "INDEX", capital = 20000) => shieldCheck({ productKey, kind, time, history, capital, rules });

test("two losses in a row today stops trading; a win in between doesn't", () => {
  const d = "2026-12-29";
  assert.match(check([tr("NIFTY", -300, at(d, "10:00")), tr("SENSEX", -200, at(d, "11:00"))], at(d, "12:00")).skip[0], /2 losses in a row today/);
  assert.equal(check([tr("NIFTY", -300, at(d, "10:00")), tr("NIFTY", 500, at(d, "10:30")), tr("SENSEX", -200, at(d, "11:00"))], at(d, "12:00")).skip.length, 0);
  assert.equal(check([tr("NIFTY", -300, at("2026-12-28", "14:00")), tr("NIFTY", -300, at(d, "10:00"))], at(d, "12:00")).skip.length, 0); // yesterday doesn't count
  assert.equal(check([tr("NIFTY", -300, at(d, "10:00"), "SKIP"), tr("NIFTY", -300, at(d, "11:00"), "SKIP")], at(d, "12:00")).skip.length, 0); // skipped alerts don't count
});

test("weekly loss limit, Monday to Sunday", () => {
  assert.equal(istWeek(at("2027-01-03", "10:00")), "2026-12-28"); // Sunday → that week's Monday
  const h = [tr("NIFTY", -1200, at("2026-12-28", "10:00")), tr("NIFTY", 300, at("2026-12-28", "11:00")), tr("SENSEX", -1200, at("2026-12-29", "10:00")), tr("CRUDEOILM", 100, at("2026-12-30", "18:00"))];
  assert.match(check(h, at("2026-12-31", "10:00")).skip.join(" "), /lost ₹2,000 this week/);
  assert.equal(check(h, at("2027-01-04", "10:00")).skip.length, 0); // new week
});

test("profit protection: 1 lot after a good day, stop after giving back half", () => {
  const d = "2026-12-29";
  const up = check([tr("NIFTY", 700, at(d, "10:00"))], at(d, "11:00"));
  assert.deepEqual([up.skip.length, up.maxLots], [0, 1]);
  assert.match(up.careful[0], /already up ₹700 today\. Take 1 lot only/);
  const gave = check([tr("NIFTY", 1000, at(d, "10:00")), tr("SENSEX", -600, at(d, "11:00"))], at(d, "12:00"));
  assert.match(gave.skip[0], /up ₹1,000 today and gave back ₹600\. Stop now and keep the ₹400 profit/);
});

test("auto-pause an instrument whose last 15 alerts lost money, and resume when it recovers", () => {
  const d = istToMs("2026-12-01", "10:00");
  const losing = Array.from({ length: 10 }, (_, i) => tr("SILVERM", i % 3 ? -200 : 150, d + i * 86400000, i % 2 ? "SKIP" : "BUY"));
  const time = d + 11 * 86400000;
  assert.match(check(losing, time, "SILVERM", "COMMODITY").skip.join(" "), /last 10 alerts lost ₹600/);
  assert.equal(check(losing, time, "CRUDEOILM", "COMMODITY").skip.length, 0); // only that instrument
  assert.equal(check(losing.slice(0, 7), time, "SILVERM", "COMMODITY").skip.length, 0); // too few to judge
  const recovered = [...losing, ...Array.from({ length: 6 }, (_, i) => tr("SILVERM", 400, time + i * 3600000, "SKIP"))];
  assert.equal(check(recovered, time + 7 * 3600000, "SILVERM", "COMMODITY").skip.length, 0);
});

test("news days and the weekly crude report", () => {
  assert.match(check([], at("2027-02-01", "10:00")).skip[0], /Budget/);
  assert.equal(check([], at("2027-02-01", "10:00"), "CRUDEOILM", "COMMODITY").skip.length, 0);
  assert.equal(crudeReportMinute(at("2026-12-30", "12:00")), 21 * 60); // winter: 9 pm IST
  assert.equal(crudeReportMinute(at("2027-06-02", "12:00")), 20 * 60); // US summer time: 8 pm IST
  assert.equal(crudeReportMinute(at("2026-12-29", "12:00")), null);
  assert.match(check([], at("2026-12-30", "20:45"), "CRUDEOILM", "COMMODITY").skip[0], /US crude stock report comes out at 9:00 pm/);
  assert.equal(check([], at("2026-12-30", "21:31"), "CRUDEOILM", "COMMODITY").skip.length, 0);
  assert.equal(shieldCheck({ productKey: "NIFTY", kind: "INDEX", time: at("2027-02-01", "10:00"), history: [], capital: 1, rules: { ...rules, on: false } }).skip.length, 0);
});

test("shield status for the dashboard, and the backtest shield", () => {
  const d = "2026-12-29";
  const st = shieldStatus({ history: [tr("NIFTY", -300, at(d, "10:00")), tr("NIFTY", -200, at(d, "11:00"))], capital: 20000, rules, time: at(d, "12:00"), products: [{ key: "NIFTY", label: "Nifty 50", kind: "INDEX" }] });
  assert.deepEqual([st.dayPnl, st.weekPnl, st.weekLimit, st.report[0].state], [-500, -500, 2000, "LEARNING"]);
  assert.match(st.checks[0].skip[0], /2 losses in a row/);
  const trades = [-300, -200, 900, 400].map((pnl, i) => ({ pnl, entryTime: at(d, "10:00") + i * 3600000, exitTime: at(d, "10:30") + i * 3600000 }));
  const { taken, skipped } = applyShield(trades, { capital: 20000, rules, productKey: "NIFTY", kind: "INDEX" });
  assert.deepEqual([taken.map(t => t.pnl), skipped.length], [[-300, -200], 2]);
});
