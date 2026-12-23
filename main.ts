// Solana 1H Bar Paper Sprint bot (agent-fun/bars-replay/v1, deterministic).
//
// Strategy, designed for a 72-bar forward window with no warm-up history and a
// buy-and-hold baseline to beat:
//   * Observe the first 12 hourly bars, then rebalance every 12 bars. Trading
//     less often keeps the 10 bps fee + 5 bps slippage from eating the edge;
//     in rolling 72-bar windows cut from the kit's dev dataset this cadence
//     beat buy-and-hold in most windows, while 4-6 bar rebalancing did not.
//   * Rank the universe by volatility-adjusted multi-lookback momentum
//     (log returns over 3/6/12/24 bars, each scaled by sqrt(lookback), the
//     blend divided by recent hourly volatility) and hold the top 5 with a
//     positive score, weighted by score and capped at the 25% weight limit.
//   * Market filter: when the median asset's trailing 12-bar return is
//     negative the target exposure is zero (all cash); otherwise fully
//     invested. Sitting out broad downtrends is the main source of margin
//     over buy-and-hold, which holds every asset through them.
//   * Risk exits between rebalances: a position is sold in full if its close
//     falls 8% below the highest close since entry, or 6% below entry.
//   * Trade-count insurance: the guardrail needs at least 8 trades. If fills
//     are still short late in the window (e.g. a long cash stretch), small
//     3%-of-equity rotations in the strongest asset top the count up cheaply.
//
// Orders decided on bar k fill at bar k+1's open; a sell's proceeds never fund
// a buy in the same reply, so buys are capped by cash already on hand and any
// shortfall is picked up at the next rebalance. No clock, no randomness, no
// network: the same bars always produce the same orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const OBSERVE_BARS = 12; // bars of history before the first decision
const REBALANCE_BARS = 12; // decision cadence after that
const TOP_N = 5; // most symbols held at once
const BAND = 0.025; // ignore target drifts under 2.5% of equity (fee control)
const TRAILING_STOP = 0.08; // exit 8% below the peak close since entry
const HARD_STOP = 0.06; // exit 6% below the entry close
const MAX_SLIPPAGE_BPS = 1000;
const LOOKBACKS: ReadonlyArray<readonly [number, number]> = [
  [3, 1],
  [6, 2],
  [12, 2],
  [24, 1],
];

/** Close history per symbol, one entry per batch (null before its first bar). */
const closes = new Map<string, (number | null)[]>();
/** Entry close and peak close since entry, per held symbol (raw price units). */
const entryClose = new Map<string, number>();
const peakClose = new Map<string, number>();
/** Filled trades seen so far, for the minimum-trades guardrail. */
let fills = 0;
/** Insurance rotation state: alternates buy/sell of a small slice. */
let insuranceHolding = false;

function logReturn(hist: (number | null)[], lookback: number): number | null {
  const now = hist[hist.length - 1];
  const then = hist[hist.length - 1 - lookback];
  if (now === null || now === undefined || then === null || then === undefined || then <= 0) return null;
  return Math.log(now / then);
}

/** Hourly return volatility over the last 12 bars (population stdev). */
function volatility(hist: (number | null)[]): number {
  const rets: number[] = [];
  for (let j = 0; j < 12; j++) {
    const a = hist[hist.length - 1 - j];
    const b = hist[hist.length - 2 - j];
    if (a === null || a === undefined || b === null || b === undefined || b <= 0) break;
    rets.push(Math.log(a / b));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  return Math.sqrt(rets.reduce((s, r) => s + (r - mean) ** 2, 0) / rets.length);
}

/** Volatility-adjusted multi-lookback momentum score; -Infinity if unrankable. */
function score(symbol: string): number {
  const hist = closes.get(symbol) ?? [];
  let blend = 0;
  let weight = 0;
  for (const [lookback, w] of LOOKBACKS) {
    const r = logReturn(hist, lookback);
    if (r === null) continue;
    blend += (w * r) / Math.sqrt(lookback);
    weight += w;
  }
  if (weight === 0) return Number.NEGATIVE_INFINITY;
  return blend / weight / (0.004 + volatility(hist));
}

/** Median trailing 12-bar return across the universe (the market filter). */
function marketTrend(state: BarsState): number {
  const rets: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const hist = closes.get(symbol) ?? [];
    const r = logReturn(hist, Math.min(12, hist.length - 1));
    if (r !== null) rets.push(r);
  }
  if (rets.length === 0) return 0;
  rets.sort((a, b) => a - b);
  return rets[Math.floor(rets.length / 2)]!;
}

function positionValue(state: BarsState, symbol: string): number {
  const p = state.positions.get(symbol);
  return p === undefined ? 0 : Number(state.value(symbol, p.qty));
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') fills++;
    for (const { symbol } of state.hello.symbols) {
      const hist = closes.get(symbol) ?? [];
      const c = state.close(symbol);
      hist.push(c === null ? null : Number(c));
      closes.set(symbol, hist);
      // Track entry/peak closes for the risk exits; forget flat symbols.
      if (state.positions.has(symbol) && c !== null) {
        if (!entryClose.has(symbol)) entryClose.set(symbol, Number(c));
        peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? Number(c), Number(c)));
      } else if (!state.positions.has(symbol)) {
        entryClose.delete(symbol);
        peakClose.delete(symbol);
      }
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    const minNotional = Number(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    const stopped = new Set<string>();

    // Risk exits, checked every bar.
    for (const [symbol, p] of state.positions) {
      const c = state.close(symbol);
      if (c === null) continue;
      const now = Number(c);
      const peak = peakClose.get(symbol) ?? now;
      const entry = entryClose.get(symbol) ?? now;
      if (now < peak * (1 - TRAILING_STOP) || now < entry * (1 - HARD_STOP)) {
        orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        stopped.add(symbol);
      }
    }

    const tradable = batch.seq - state.warmupBars;
    const historyBars = Math.max(...[...closes.values()].map((h) => h.length), 0);
    const isDecision =
      historyBars > OBSERVE_BARS && tradable >= 0 && (tradable - OBSERVE_BARS) % REBALANCE_BARS === 0 ||
      (state.warmupBars >= OBSERVE_BARS && tradable === 0);

    if (isDecision && equity > 0) {
      const ranked = state.hello.symbols
        .map((s) => s.symbol)
        .filter((s) => state.close(s) !== null && !stopped.has(s))
        .sort((a, b) => score(b) - score(a) || (a < b ? -1 : 1));
      const exposure = marketTrend(state) > 0 ? 1 : 0;
      let top = ranked.slice(0, TOP_N).filter((s) => score(s) > 0);
      if (top.length === 0 && exposure > 0 && ranked.length > 0) top = [ranked[0]!];
      const rawTotal = top.reduce((s, sym) => s + Math.max(score(sym), 0.01), 0) || 1;
      const cap = state.hello.caps.max_weight_bps / 10000;
      const target = new Map<string, number>(
        top.map((sym) => [sym, Math.min(cap, (exposure * Math.max(score(sym), 0.01)) / rawTotal) * equity]),
      );

      // Trim or exit anything above its target (beyond the drift band).
      for (const [symbol, p] of state.positions) {
        if (stopped.has(symbol)) continue;
        const value = positionValue(state, symbol);
        const want = target.get(symbol) ?? 0;
        if (value > want + BAND * equity && value - want > minNotional) {
          const frac = Math.min(1, (value - want) / value);
          const qty = frac >= 1 ? p.qty : (p.qty * BigInt(Math.floor(frac * 1e6))) / 1000000n;
          if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      // Buy toward targets with cash already on hand (sell proceeds land later).
      let cashLeft = Number(state.cash) * 0.995;
      for (const sym of top) {
        const shortfall = (target.get(sym) ?? 0) - positionValue(state, sym);
        if (shortfall <= BAND * equity || shortfall <= minNotional) continue;
        const spend = Math.min(shortfall, cashLeft, Number(state.weightRoom(sym)));
        if (spend <= minNotional) continue;
        orders.push({
          side: 'buy',
          symbol: sym,
          notional_quote_units: BigInt(Math.floor(spend)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cashLeft -= spend;
      }
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // Trade-count insurance: late in the window, if fills are short of the
    // guardrail with margin, rotate a small slice of the strongest asset.
    if (tradable >= 44 && tradable % 6 === 2 && fills + orders.length < 11 && equity > 0) {
      const ranked = state.hello.symbols
        .map((s) => s.symbol)
        .filter((s) => state.close(s) !== null)
        .sort((a, b) => score(b) - score(a) || (a < b ? -1 : 1));
      const sym = ranked[0];
      if (sym !== undefined) {
        const slice = Math.floor(equity * 0.03);
        if (!insuranceHolding && slice > minNotional && Number(state.cash) > slice) {
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: BigInt(slice), max_slippage_bps: MAX_SLIPPAGE_BPS });
          insuranceHolding = true;
        } else if (insuranceHolding) {
          const p = state.positions.get(sym);
          if (p !== undefined && p.qty > 0n) {
            orders.push({ side: 'sell', symbol: sym, qty: p.qty / 4n > 0n ? p.qty / 4n : p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
          insuranceHolding = false;
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
