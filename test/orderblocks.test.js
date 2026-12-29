import { test } from "node:test";
import assert from "node:assert/strict";
import { findOrderBlocks } from "../src/orderblocks.js";

const flat = (n, p, t0 = 0) => Array.from({ length: n }, (_, i) => ({ time: t0 + i, open: p, high: p + 1, low: p - 1, close: p + (i % 2 ? 0.5 : -0.5) }));

test("bullish order block: last falling candle before a strong jump; dropped once broken", () => {
  const c = [...flat(20, 100), { time: 20, open: 100.5, high: 101, low: 98.5, close: 99 }, // last red candle
    { time: 21, open: 99, high: 104, low: 99, close: 103.5 }, { time: 22, open: 103.5, high: 107, low: 103, close: 106.5 }, ...flat(5, 106, 23).map(x => ({ ...x, time: x.time }))];
  const ob = findOrderBlocks(c);
  assert.equal(ob.bullish.length, 1);
  assert.deepEqual([ob.bullish[0].low, ob.bullish[0].high, ob.bullish[0].tested, ob.bullish[0].inside], [98.5, 100.5, false, false]);
  assert.ok(ob.bullish[0].distPct > 4);
  const broken = [...c, { time: 40, open: 100, high: 100, low: 96, close: 97 }];
  assert.equal(findOrderBlocks(broken).bullish.length, 0);
  const tested = [...c, { time: 40, open: 101, high: 101.5, low: 100, close: 101.2 }];
  assert.deepEqual([findOrderBlocks(tested).bullish[0].tested, findOrderBlocks(tested).bullish[0].inside], [true, false]);
});

test("bearish order block: last rising candle before a strong drop", () => {
  const c = [...flat(20, 100), { time: 20, open: 99.5, high: 101.5, low: 99.4, close: 101 },
    { time: 21, open: 101, high: 101, low: 96, close: 96.5 }, { time: 22, open: 96.5, high: 97, low: 93, close: 93.5 }, ...flat(5, 94, 23)];
  const ob = findOrderBlocks(c);
  assert.deepEqual([ob.bearish.length, ob.bearish[0].low, ob.bearish[0].high], [1, 99.5, 101.5]);
  assert.equal(ob.bullish.length, 0);
  assert.equal(findOrderBlocks(flat(10, 100)).bearish.length, 0); // too little data
});
