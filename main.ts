// Breadth-gated momentum rotation for hourly Solana bars.
//
// Idea, in one paragraph: buy-and-hold is fully invested in everything all
// the time, so the only ways past it are (a) be less invested when the whole
// basket is falling, (b) be concentrated in the strongest names when it is
// rising, and (c) not give the edge back in fees. This bot therefore sets a
// gross exposure from the basket's median momentum and breadth, ranks the
// seven symbols by volatility-penalised momentum, holds at most four of
// them, and only trades on an eight-hour cadence outside a wide no-trade
// band (stops and a regime break excepted). Everything is a pure function
// of the bars seen so far: no clock, no network, no randomness. The scored
// window is a fresh 72 hours with no warm-up, so early sizing stays modest
// until the momentum and breadth signals have real history behind them.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ helpers

const clamp = (x: number, lo: number, hi: number): number =>
  x < lo ? lo : x > hi ? hi : x;

const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Exponential moving average of the tail of `xs` (seeded at its first value). */
function ema(xs: number[], period: number): number {
  if (xs.length === 0) return 0;
  const k = 2 / (period + 1);
  let e = xs[Math.max(0, xs.length - period * 3)]!;
  for (let i = Math.max(0, xs.length - period * 3) + 1; i < xs.length; i++) {
    e += k * (xs[i]! - e);
  }
  return e;
}

/** Simple return over the last `k` bars, or since the first bar if shorter. */
function ret(xs: number[], k: number): number {
  if (xs.length < 2) return 0;
  const back = Math.min(k, xs.length - 1);
  const from = xs[xs.length - 1 - back]!;
  return from > 0 ? xs[xs.length - 1]! / from - 1 : 0;
}

/** Per-bar volatility: stdev of the last up-to-24 log returns. */
function vol(xs: number[]): number {
  const n = Math.min(24, xs.length - 1);
  if (n < 3) return 0.015;
  const rs: number[] = [];
  for (let i = xs.length - n; i < xs.length; i++) {
    if (xs[i - 1]! > 0 && xs[i]! > 0) rs.push(Math.log(xs[i]! / xs[i - 1]!));
  }
  if (rs.length < 3) return 0.015;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rs.length;
  return clamp(Math.sqrt(variance), 0.002, 0.12);
}

// A mild prior for the deeper, steadier legs of the basket. It only tilts
// weights; the momentum score decides who is held at all.
const PRIOR: Record<string, number> = {
  SOL: 1.15, WETH: 1.1, JITOSOL: 1.05, RAY: 1.0,
  WIF: 0.95, POPCAT: 0.95, FARTCOIN: 0.92,
};

interface Features {
  symbol: string;
  price: number;
  mom: number; // blended 6/12/24-bar momentum
  score: number; // momentum + trend gaps, penalised by volatility
  vol: number;
  trendUp: boolean; // fast EMA above slow EMA
  ret12: number;
  ret6: number;
  bars: number;
}

// ------------------------------------------------------------------ state

const history = new Map<string, number[]>(); // closes, oldest first
const peakPrice = new Map<string, number>(); // best close since position opened
const cooldownUntil = new Map<string, number>(); // tradable-bar index
let filledTrades = 0;
let peakEquity = 0;
let pendingBuys = false; // sells last bar freed cash; finish the rotation now

function features(state: BarsState, symbol: string): Features | null {
  const xs = history.get(symbol);
  const info = state.symbols.get(symbol);
  if (!xs || xs.length === 0 || !info) return null;
  const price = xs[xs.length - 1]!;
  const mom = 0.3 * ret(xs, 6) + 0.4 * ret(xs, 12) + 0.3 * ret(xs, 24);
  const fast = ema(xs, 6);
  const slow = ema(xs, 18);
  const v = vol(xs);
  const raw = mom + 0.5 * (slow > 0 ? fast / slow - 1 : 0) + 0.25 * (slow > 0 ? price / slow - 1 : 0);
  return {
    symbol,
    price,
    mom,
    score: raw - 1.0 * v,
    vol: v,
    trendUp: fast > slow,
    ret12: ret(xs, 12),
    ret6: ret(xs, 6),
    bars: xs.length,
  };
}

/**
 * Target weights (fractions of equity) for this bar.
 * Gross exposure follows the basket regime; the split follows the ranking.
 */
function targetWeights(state: BarsState, t: number): Map<string, number> {
  const feats: Features[] = [];
  for (const symbol of state.symbols.keys()) {
    const f = features(state, symbol);
    if (f) feats.push(f);
  }
  const targets = new Map<string, number>();
  if (feats.length === 0) return targets;

  const marketMom = median(feats.map((f) => f.mom));
  const breadth = feats.filter((f) => f.trendUp).length / feats.length;

  // Regime gate: ~0.56 invested in a flat basket, ~0.87 in a strong tape,
  // ~0.2 in a falling one, nudged by how many names confirm the trend.
  // The gate is asymmetric: it cuts exposure faster on the way down than
  // it adds on the way up, because a long-only book's losses compound
  // against a fixed drawdown guardrail while missed upside does not.
  const gateScale = marketMom < 0 ? 0.025 : 0.04;
  let gross = clamp(
    0.15 + 0.82 * sigmoid(marketMom / gateScale) + 0.12 * (breadth - 0.5),
    0.08,
    0.97,
  );
  // A sharp recent leg down overrides the slower blended signal.
  if (median(feats.map((f) => f.ret6)) < -0.03) gross *= 0.6;
  // With little history (no warm-up) the signals are mostly noise, so the
  // book starts at about half size and earns its way to full exposure.
  const confidence = clamp(median(feats.map((f) => f.bars)) / 24, 0, 1);
  gross *= 0.55 + 0.45 * confidence;

  // Portfolio-level brake: protect the 25% drawdown guardrail long before
  // it is in danger, at the cost of some upside after a bad stretch.
  const equity = Number(state.equity);
  if (peakEquity > 0) {
    const dd = 1 - equity / peakEquity;
    if (dd > 0.16) gross = Math.min(gross, 0.18);
    else if (dd > 0.1) gross *= 0.55;
  }

  const held = (f: Features): boolean => state.positions.has(f.symbol);
  // Hysteresis: an incumbent must be clearly beaten to be rotated out.
  // Without it, near-tied scores swap names every rebalance and the fees
  // (15bps a side plus impact) eat the ranking edge whole.
  // In a falling tape the "strongest" names are usually just the most
  // volatile relief rallies; rank defensively there, by momentum in a
  // rising tape.
  const defensive = marketMom < -0.02;
  const eff = (f: Features): number =>
    f.score + (held(f) ? 0.01 : 0) - (defensive ? 1.5 * f.vol : 0);
  const ranked = [...feats].sort(
    (a, b) => eff(b) - eff(a) || (a.symbol < b.symbol ? -1 : 1),
  );
  const cooled = (f: Features): boolean => (cooldownUntil.get(f.symbol) ?? -1) > t;

  // Absolute-momentum filter: a name falling over 12h is not bought just
  // for being the least bad, unless nothing at all qualifies. Incumbents
  // are kept on a looser bar than new names are admitted on.
  let picks = ranked
    .filter(
      (f) =>
        !cooled(f) &&
        (held(f)
          ? f.score > -0.01 && f.ret12 > -0.04
          : f.score > 0.005 && f.ret12 > -0.03),
    )
    .slice(0, 4);
  if (picks.length === 0) {
    picks = ranked.filter((f) => !cooled(f)).slice(0, 3);
    gross *= 0.5; // defensive starter basket, not a conviction position
  }

  // Weight by conviction and inverse volatility, then cap each name at 23%
  // (under the 25% harness cap, leaving room for the fill to drift) and
  // redistribute whatever the cap frees.
  const rawWeight = new Map<string, number>();
  for (const f of picks) {
    const conviction = Math.exp(clamp(f.score * 6, -1, 1.5));
    const calm = Math.sqrt(0.012 / (0.012 + f.vol));
    rawWeight.set(f.symbol, conviction * calm * (PRIOR[f.symbol] ?? 1));
  }
  let remaining = gross;
  let pool = picks.map((f) => f.symbol);
  while (pool.length > 0 && remaining > 0.001) {
    const total = pool.reduce((a, s) => a + rawWeight.get(s)!, 0);
    const capped = pool.filter((s) => (remaining * rawWeight.get(s)!) / total > 0.23);
    if (capped.length === 0) {
      for (const s of pool) targets.set(s, (remaining * rawWeight.get(s)!) / total);
      break;
    }
    for (const s of capped) {
      targets.set(s, 0.23);
      remaining -= 0.23;
    }
    pool = pool.filter((s) => !capped.includes(s));
  }
  // Dust targets cost more in fees and attention than they can earn.
  for (const [s, w] of targets) if (w < 0.03) targets.delete(s);
  return targets;
}

// ------------------------------------------------------------------ orders

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  for (const bar of batch.bars) {
    const info = state.symbols.get(bar.symbol);
    if (!info) continue;
    const close = Number(BigInt(bar.c)) / 10 ** info.price_scale;
    if (!(close > 0)) continue;
    const xs = history.get(bar.symbol) ?? [];
    xs.push(close);
    if (xs.length > 200) xs.splice(0, xs.length - 200);
    history.set(bar.symbol, xs);
  }
  for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;

  if (state.warmingUp) return [];
  const t = state.seq - state.warmupBars; // tradable-bar index, 0-based

  const quoteScale = 10 ** state.hello.capital.quote_scale;
  const equity = Number(state.equity) / quoteScale;
  if (!(equity > 0)) return [];
  peakEquity = Math.max(peakEquity, Number(state.equity));

  const orders: OrderInput[] = [];
  const sold = new Set<string>();

  // --- stops, checked every bar -------------------------------------------
  for (const [symbol, pos] of state.positions) {
    const f = features(state, symbol);
    if (!f || pos.qty === 0n) continue;
    const peak = Math.max(peakPrice.get(symbol) ?? f.price, f.price);
    peakPrice.set(symbol, peak);
    const valueNow = Number(state.value(symbol, pos.qty)) / quoteScale;
    const cost = Number(pos.cost) / quoteScale;
    const pnl = cost > 0 ? valueNow / cost - 1 : 0;
    const fromPeak = peak > 0 ? f.price / peak - 1 : 0;
    const stopPct = clamp(2.6 * f.vol * Math.sqrt(8), 0.07, 0.14);
    const trailPct = clamp(3.2 * f.vol * Math.sqrt(8), 0.09, 0.16);
    if (!f.trendUp && (pnl < -stopPct || fromPeak < -trailPct)) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 300 });
      sold.add(symbol);
      cooldownUntil.set(symbol, t + 6);
      peakPrice.delete(symbol);
    }
  }
  for (const symbol of [...peakPrice.keys()]) {
    if (!state.positions.has(symbol)) peakPrice.delete(symbol);
  }
  if (orders.length > 0) {
    pendingBuys = true; // redeploy (or not) next bar, once cash is real
    return orders;
  }

  // --- decide whether this bar rebalances ---------------------------------
  const feats: Features[] = [];
  for (const symbol of state.symbols.keys()) {
    const f = features(state, symbol);
    if (f) feats.push(f);
  }
  const crash = median(feats.map((f) => ret(history.get(f.symbol)!, 3))) < -0.05;
  const scheduled = t % 8 === 0;
  if (!scheduled && !pendingBuys && !crash) return [];
  const finishingRotation = pendingBuys && !scheduled;
  pendingBuys = false;

  const targets = targetWeights(state, t);
  // Late in an assumed 72-bar scored window a fresh buy has little time to
  // earn its round-trip cost; hold what we have instead of adding.
  const noNewBuys = t >= 67;
  const band = finishingRotation ? 0.025 : t >= 60 ? 0.055 : 0.045;

  const current = new Map<string, number>();
  for (const symbol of state.symbols.keys()) {
    const pos = state.positions.get(symbol);
    current.set(
      symbol,
      pos ? Number(state.value(symbol, pos.qty)) / quoteScale / equity : 0,
    );
  }

  // --- sells first (their proceeds cannot fund buys in the same reply) ----
  let soldAny = false;
  for (const [symbol, cur] of current) {
    if (cur <= 0 || sold.has(symbol)) continue;
    const target = targets.get(symbol) ?? 0;
    const pos = state.positions.get(symbol)!;
    if (target === 0 && cur > 0.012) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 200 });
      soldAny = true;
      peakPrice.delete(symbol);
    } else if (cur - target > band && cur > 0) {
      const fracBps = BigInt(Math.floor(((cur - target) / cur) * 10000));
      const qty = (pos.qty * fracBps) / 10000n;
      const notional = (cur - target) * equity;
      if (qty > 0n && notional > 60) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: 200 });
        soldAny = true;
      }
    }
  }

  // --- buys, limited to cash actually in hand ------------------------------
  if (!noNewBuys && !(crash && !scheduled && !finishingRotation)) {
    const needs: { symbol: string; need: number }[] = [];
    for (const [symbol, target] of targets) {
      const need = target - (current.get(symbol) ?? 0);
      if (need > band) needs.push({ symbol, need });
    }
    needs.sort((a, b) => b.need - a.need || (a.symbol < b.symbol ? -1 : 1));
    const cashAvail = Math.max(0, Number(state.cash) / quoteScale - 0.01 * equity);
    const totalNeed = needs.reduce((a, n) => a + n.need * equity, 0);
    const scale = totalNeed > 0 ? Math.min(1, cashAvail / totalNeed) : 0;
    if (scale < 0.85 && soldAny) pendingBuys = true;
    for (const { symbol, need } of needs) {
      let notional = need * equity * scale;
      const room = Number(state.weightRoom(symbol)) / quoteScale;
      notional = Math.min(notional, room);
      if (notional < 60) continue;
      // Do not pay more than ~90bps of pool impact for size; shrink instead.
      const impact = state.impactBps(symbol, BigInt(Math.floor(notional * quoteScale)));
      if (impact !== null && impact > 90n) notional *= 90 / Number(impact);
      if (notional < 60) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(notional * quoteScale)),
        max_slippage_bps: 175,
      });
    }
  }

  // --- guardrail insurance: at least 8 filled trades -----------------------
  // The basket entry plus four-hourly rotations clear this in any normal
  // tape; this only fires in a tape so flat nothing ever crossed the band.
  if (orders.length === 0 && filledTrades < 8 && t >= 44 && t % 3 === 2) {
    const ranked = [...feats].sort((a, b) => b.score - a.score);
    for (const f of ranked) {
      const room = Number(state.weightRoom(f.symbol)) / quoteScale;
      const spend = Math.min(0.02 * equity, room, Number(state.cash) / quoteScale - 10);
      if (spend > 25) {
        orders.push({
          side: 'buy',
          symbol: f.symbol,
          notional_quote_units: BigInt(Math.floor(spend * quoteScale)),
          max_slippage_bps: 175,
        });
        break;
      }
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({ onBatch });
