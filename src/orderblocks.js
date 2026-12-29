/**
 * Order blocks: price areas where big players placed large orders.
 *
 * A bullish order block is the last falling candle before a strong jump up (the jump must be at
 * least IMPULSE × ATR within the next few candles). Its zone runs from that candle's low to its
 * open. A bearish order block is the last rising candle before a strong drop; its zone runs from
 * its open to its high.
 * A zone is "broken" (dropped) once a later candle closes through it, and "tested" once price
 * came back into it after it formed. Only unbroken zones are returned, nearest to the price first.
 */
export function atrSeries(candles, len = 14) {
  const out = []; let atr = null;
  candles.forEach((c, i) => {
    const tr = i ? Math.max(c.high - c.low, Math.abs(c.high - candles[i - 1].close), Math.abs(c.low - candles[i - 1].close)) : c.high - c.low;
    atr = atr === null ? tr : (atr * (len - 1) + tr) / len;
    out.push(atr);
  });
  return out;
}

export function findOrderBlocks(candles, { impulse = 1.5, lookahead = 3, atrLen = 14, keep = 2 } = {}) {
  if (!candles?.length || candles.length < atrLen + lookahead + 1) return { bullish: [], bearish: [], price: candles?.at(-1)?.close ?? null };
  const atr = atrSeries(candles, atrLen), zones = [];
  for (let i = atrLen; i < candles.length - 1; i++) {
    const c = candles[i], next = candles.slice(i + 1, i + 1 + lookahead);
    if (!next.length) continue;
    const up = Math.max(...next.map(n => n.close)) - c.high, down = c.low - Math.min(...next.map(n => n.close));
    if (c.close < c.open && up >= impulse * atr[i]) zones.push({ side: "BULLISH", low: c.low, high: c.open, time: c.time, strength: Math.round((up / atr[i]) * 10) / 10, at: i });
    if (c.close > c.open && down >= impulse * atr[i]) zones.push({ side: "BEARISH", low: c.open, high: c.high, time: c.time, strength: Math.round((down / atr[i]) * 10) / 10, at: i });
  }
  const price = candles.at(-1).close, live = [];
  for (const z of zones) {
    const after = candles.slice(z.at + 1 + lookahead);
    const broken = z.side === "BULLISH" ? after.some(c => c.close < z.low) : after.some(c => c.close > z.high);
    if (broken) continue;
    const tested = z.side === "BULLISH" ? after.some(c => c.low <= z.high) : after.some(c => c.high >= z.low);
    const dist = z.side === "BULLISH" ? ((price - z.high) / price) * 100 : ((z.low - price) / price) * 100;
    live.push({ side: z.side, low: round(z.low), high: round(z.high), time: z.time, strength: z.strength, tested, distPct: Math.round(dist * 100) / 100, inside: price >= z.low && price <= z.high });
  }
  // Nearest first; zones overlapping a nearer one of the same side are merged away.
  const pick = side => {
    const out = [];
    for (const z of live.filter(z => z.side === side).sort((a, b) => Math.abs(a.distPct) - Math.abs(b.distPct))) {
      if (out.some(o => z.low <= o.high && z.high >= o.low)) continue;
      out.push(z); if (out.length >= keep) break;
    }
    return out;
  };
  return { bullish: pick("BULLISH"), bearish: pick("BEARISH"), price: round(price) };
}

const round = n => Math.round(n * 100) / 100;
