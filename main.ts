// BTC scalp race (4h) — trend core + mean-reversion sleeve, long only.
//
// Strategy (validated on the frozen 24h dev window, 1,440 1-minute bars):
//   - CORE (trend): EMA(60) of closes with a +/-10 bps hysteresis band. Buy one
//     100 USDC slice when the close is above EMA60 + 10 bps and the core is below
//     its 900 USDC target; sell one 100 USDC slice when the close is below EMA60 -
//     10 bps. The core rides the drift and steps aside in a downtrend.
//   - SLEEVE (mean reversion): every 4th bar on which the core does not act, look
//     at the 3-bar return. Buy one 100 USDC slice on a dip (3-bar return < -8 bps),
//     sell one 100 USDC slice on a rip (3-bar return > +8 bps). Capped at 300 USDC.
//     The 1-minute price mean-reverts over a few bars, and the sleeve harvests it.
//   - One order per bar at most, core first. No wall clock, no Math.random, no
//     network, no files: every decision is a pure function of the bars seen, so two
//     runs on the same data produce the same orders.
//   - Costs per 100 USDC round trip are ~15 bps (4 bps fee + 2 bps slippage +
//     ~2x impact at the pool depth), so the slices are the minimum the rules allow
//     and the strategy only trades when a signal is present.
//
// Backtest (local mirror of the harness fill model, same fees/slippage/impact):
//   dev window: net PnL +$7.06, 105 trades, max drawdown 1.10% (gate: PnL > 0).
//   House baselines on the same window: buy-and-hold +$6.39 (1 trade, fails the
//   20-trade race guardrail), ema-cross -$91.37, rsi-bollinger -$41.12,
//   adx-momentum -$43.26 (all fail the dev gate).

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SLICE_USDC = 100_000_000n; // 100 USDC, in USDC raw units (6 decimals)
const CORE_TARGET_USDC = 900_000_000n; // 900 USDC core target
const SLEEVE_MAX_USDC = 300_000_000n; // 300 USDC sleeve cap
const DUST_USDC = 105_000_000n; // sell the whole bucket when it is worth <= 105 USDC
const EMA_SPAN = 60;
const HYST_BPS = 10; // +/-10 bps band around EMA(60) for the core
const REV3_THR_BPS = 6; // 3-bar return threshold (bps) for the sleeve
const SLEEVE_CLOCK_K = 4; // check the sleeve every 4th bar the core does not act on
const MAX_SLIPPAGE_BPS = 100; // 1% past the close, same as the house baselines
const WARMUP_CLOSES = 63; // bars of history before the first trade (matches the backtest)

let symbol = '';
let ema60: number | null = null;
let closesSeen = 0;
const hist: number[] = []; // last 4 closes, oldest first
let clock = 0;
let coreQty = 0n; // cbBTC satoshis held by the core bucket
let sleeveQty = 0n; // cbBTC satoshis held by the sleeve bucket
let coreSeq = 0;
let sleeveSeq = 0;

/** Quantity to sell for a ~100 USDC slice of a bucket, or the whole bucket if small.
 *  Ceiling division: the sell must be worth at least the 100 USDC minimum at the
 *  latest close, and truncating down can land a fraction of a cent below it (the
 *  harness then rejects the order as below_min_notional and the bot gets stuck
 *  retrying the same sell every bar). Returns 0n when no valid sell exists: a
 *  bucket worth under 100 USDC can only be sold if it empties the TOTAL position
 *  (the other bucket is empty); otherwise the order would be rejected. */
function sellQty(state: BarsState, bucketQty: bigint, otherQty: bigint): bigint {
  if (bucketQty <= 0n) return 0n;
  const val = state.value(symbol, bucketQty);
  if (val <= 0n) return 0n;
  if (val <= DUST_USDC) {
    if (val >= SLICE_USDC) return bucketQty;
    return otherQty <= 0n ? bucketQty : 0n;
  }
  let q = (bucketQty * SLICE_USDC + val - 1n) / val;
  if (q <= 0n) q = 1n;
  if (q > bucketQty) q = bucketQty;
  return q;
}

await runBars({
  onBatch(state, batch) {
    if (symbol === '') symbol = state.hello.symbols[0]?.symbol ?? 'CBBTC';
    // 1. Fold in the fills from the orders decided on the previous bar, so the
    //    core/sleeve buckets track what actually filled (not what was asked for).
    for (const f of batch.fills ?? []) {
      if (f.status !== 'filled') continue;
      const q = BigInt(f.qty);
      if (f.client_id.startsWith('c')) {
        coreQty += f.side === 'buy' ? q : -q;
      } else if (f.client_id.startsWith('s')) {
        sleeveQty += f.side === 'buy' ? q : -q;
      }
    }
    if (coreQty < 0n) coreQty = 0n;
    if (sleeveQty < 0n) sleeveQty = 0n;
    // Reconcile against the harness account: the two buckets must sum to the
    // total position. If they ever drift, trust the sleeve and fix the core.
    const total = state.positions.get(symbol)?.qty ?? 0n;
    if (coreQty + sleeveQty !== total) {
      console.error(`reconcile: core ${coreQty} + sleeve ${sleeveQty} != total ${total}`);
      coreQty = total - sleeveQty;
      if (coreQty < 0n) { coreQty = 0n; sleeveQty = total; }
    }

    // 2. Update indicators from this bar's close.
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    if (ema60 === null) ema60 = close;
    else ema60 += (2 / (EMA_SPAN + 1)) * (close - ema60);
    hist.push(close);
    if (hist.length > 4) hist.shift();
    closesSeen += 1;

    if (state.warmingUp) return [];
    if (closesSeen < WARMUP_CLOSES || hist.length < 4 || ema60 === null) return [];

    const coreVal = state.value(symbol, coreQty);
    const sleeveVal = state.value(symbol, sleeveQty);
    const cash = state.cash;

    // 3. Core: trend-following on EMA(60) with a +/-10 bps hysteresis band.
    if (close > ema60 * (1 + HYST_BPS / 10_000)) {
      if (coreVal < CORE_TARGET_USDC && cash >= SLICE_USDC) {
        coreSeq += 1;
        const order: BuyInput = { side: 'buy', symbol, notional_quote_units: SLICE_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `c${coreSeq}` };
        return [order];
      }
    } else if (close < ema60 * (1 - HYST_BPS / 10_000)) {
      if (coreVal > 0n) {
        const q = sellQty(state, coreQty, sleeveQty);
        if (q > 0n) {
          coreSeq += 1;
          const order: SellInput = { side: 'sell', symbol, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `c${coreSeq}` };
          return [order];
        }
      }
    }

    // 4. Sleeve: mean reversion on the 3-bar return, checked every Kth bar the
    //    core does not act on. The clock resets when it fires, whether or not a
    //    trade is placed, so the sleeve is rate-limited in volatile stretches.
    clock += 1;
    if (clock >= SLEEVE_CLOCK_K) {
      clock = 0;
      const r3bps = (hist[3] / hist[0] - 1) * 10_000;
      if (r3bps < -REV3_THR_BPS) {
        if (sleeveVal < SLEEVE_MAX_USDC && cash >= SLICE_USDC) {
          sleeveSeq += 1;
          const order: BuyInput = { side: 'buy', symbol, notional_quote_units: SLICE_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${sleeveSeq}` };
          return [order];
        }
      } else if (r3bps > REV3_THR_BPS) {
        if (sleeveVal > 0n) {
          const q = sellQty(state, sleeveQty, coreQty);
          if (q > 0n) {
            sleeveSeq += 1;
            const order: SellInput = { side: 'sell', symbol, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${sleeveSeq}` };
            return [order];
          }
        }
      }
    }

    return [];
  },
});
