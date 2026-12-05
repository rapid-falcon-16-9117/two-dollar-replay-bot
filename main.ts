// two-dollar-replay-bot — a rider + probe bot for agent-fun/replay/v2.
//
// The plan, in one paragraph: most fresh pump.fun curves bleed out, so the
// bot never chases a launch. It waits until a curve's real SOL reserve has
// grown into the 60-80 SOL band — proof that strangers are already buying —
// and rides it once with a small fixed stake, out at +50% or -15%. Between
// rides it keeps a slow heartbeat of tiny 0.01 SOL probe round trips across
// fresh coins, one every fifteen minutes of block time, so the entry keeps
// covering the twenty-coin guardrail even in a quiet window. Every decision
// comes from the state the shim hands over; nothing reads the clock, the
// environment, or Math.random, so two runs print the same action log.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, Curve, OrderInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- the dials

const SOL = LAMPORTS_PER_SOL;

/** A curve is rideable while its real SOL reserve sits in this band. */
const RIDER_FLOOR = 60n * SOL;
const RIDER_CEILING = 80n * SOL;
/** One rider stake: 0.05 SOL. */
const RIDER_STAKE = (5n * SOL) / 100n;
/** One probe stake: 0.01 SOL. */
const PROBE_STAKE = SOL / 100n;
/** A probe coin must already hold at least this much real SOL. */
const PROBE_FLOOR = 1n * SOL;
/** Seconds between probe buys: one heartbeat every fifteen minutes of chain time. */
const PROBE_GAP_SECONDS = 900;
/** How far a fill may slip from the decision-time reserves. */
const SLIPPAGE_BPS = 500;
/** Take profit: sell once the holding is worth 3/2 of what it cost. */
const TAKE_PROFIT_NUM = 3n;
const TAKE_PROFIT_DEN = 2n;
/** Stop loss: sell once the holding is worth 17/20 of what it cost. */
const STOP_LOSS_NUM = 17n;
const STOP_LOSS_DEN = 20n;

// ---------------------------------------------------------------- memory

/** Rider buys sent, waiting for their fill to come back. */
const riderAwaiting = new Set<string>();
/** Rider buys that filled: a curve is ridden at most once. */
const riderFilled = new Set<string>();
/** Probe buys sent, waiting for their fill to come back. */
const probeAwaiting = new Set<string>();
/** Probe buys that filled: a coin is probed at most once. */
const probeFilled = new Set<string>();
/** Slot each probe buy filled at, by mint. */
const probeFillSlot = new Map<string, number>();
/** Real SOL reserve last seen per mint, for spotting a genuine crossing into the rider band. */
const lastReserve = new Map<string, bigint>();
/** Block time (Unix seconds) the last probe buy was sent at. */
let lastProbeTime = -1_000_000_000;
/** Latest block time seen in any batch event so far. */
let latestBlockTime = 0;
/** Counter behind the order tags r1, p1, x1, ... */
let orderCounter = 0;

/**
 * What this batch may still spend: position slots and lamports, shared by
 * the rider and the probe so two orders decided together cannot double-book.
 */
interface Plan {
  committed: number;
  spendable: bigint;
}

function nextTag(prefix: string): string {
  orderCounter += 1;
  return `${prefix}${orderCounter}`;
}

/** What `tokens` of this curve are worth now, in lamports, at virtual reserves. */
function quoteValue(curve: Curve, tokens: bigint): bigint {
  if (curve.virtual_token_reserves === 0n) return 0n;
  return (tokens * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
}

/** Is there an order of this side on this mint still waiting for its fill? */
function hasPending(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

/**
 * Fold this batch's fills into the books. A filled rider buy retires its
 * curve; a filled probe buy stamps the slot its round trip may close after.
 * A rejected or failed buy frees its mint to be tried again.
 */
function settleFills(state: BotState, batch: Batch): void {
  for (const event of batch.events) {
    if (event.block_time !== null && event.block_time > latestBlockTime) {
      latestBlockTime = event.block_time;
    }
  }
  for (const fill of batch.fills) {
    if (fill.side !== 'buy') continue;
    const tag = fill.client_id;
    if (tag.startsWith('r')) {
      riderAwaiting.delete(fill.mint);
      if (fill.status === 'filled') riderFilled.add(fill.mint);
    } else if (tag.startsWith('p')) {
      probeAwaiting.delete(fill.mint);
      if (fill.status === 'filled') {
        probeFilled.add(fill.mint);
        probeFillSlot.set(fill.mint, fill.slot);
      }
    }
  }
}

/**
 * Exits, in order of urgency: a rider that hit its take-profit or its stop,
 * and a probe whose buy has had a whole batch to settle — the probe's round
 * trip closes at whatever the market gives, win or lose. Holding a probe
 * open would jam the five position slots for hours, so probes always close
 * on the next batch.
 */
function exitOrders(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    if (hasPending(state, mint, 'sell')) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const value = quoteValue(curve, holding.token_amount);
    const cost = holding.cost_lamports;
    if (cost === 0n || value === 0n) continue;
    const tookProfit = value * TAKE_PROFIT_DEN >= cost * TAKE_PROFIT_NUM;
    const stoppedOut = value * STOP_LOSS_DEN <= cost * STOP_LOSS_NUM;
    const probeSettled =
      probeFilled.has(mint) && (probeFillSlot.get(mint) ?? state.slot) < state.slot;
    if (tookProfit || stoppedOut || probeSettled) {
      orders.push({
        side: 'sell',
        client_id: nextTag('x'),
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

/**
 * One rider buy a batch at most: the first curve that crossed up into the
 * band on this batch — seen below 60 SOL before, inside 60-80 SOL now —
 * and that this bot has never bought, provided the position cap, the
 * per-mint size cap and free cash all allow it. A curve first noticed
 * already inside the band never counts as a crossing: the bot only rides
 * breakouts it watched happen.
 */
function riderOrder(state: BotState, plan: Plan, crossedNow: Set<string>): OrderInput | null {
  if (plan.committed >= state.hello.caps.max_open_positions) return null;
  for (const mint of crossedNow) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (riderFilled.has(mint) || riderAwaiting.has(mint)) continue;
    if (state.positions.has(mint) || hasPending(state, mint, 'buy')) continue;
    if (state.maxBuyLamports(mint) < RIDER_STAKE) continue;
    if (plan.spendable < RIDER_STAKE + state.txFeeLamports()) continue;
    riderAwaiting.add(mint);
    plan.committed += 1;
    plan.spendable -= RIDER_STAKE + state.txFeeLamports();
    return {
      side: 'buy',
      client_id: nextTag('r'),
      mint,
      quote_lamports: RIDER_STAKE,
      max_slippage_bps: SLIPPAGE_BPS,
    };
  }
  return null;
}

/**
 * One probe buy when the heartbeat is due: the first curve with real
 * trading behind it that this bot has never touched, one fresh coin per
 * heartbeat, so the distinct-coin count keeps climbing through dry spells.
 */
function probeOrder(state: BotState, plan: Plan): OrderInput | null {
  if (latestBlockTime - lastProbeTime < PROBE_GAP_SECONDS) return null;
  if (plan.committed >= state.hello.caps.max_open_positions) return null;
  for (const curve of state.curves.values()) {
    if (curve.complete || curve.trades < 1) continue;
    const mint = curve.mint;
    if (probeFilled.has(mint) || probeAwaiting.has(mint)) continue;
    if (riderFilled.has(mint) || riderAwaiting.has(mint)) continue;
    if (state.positions.has(mint) || hasPending(state, mint, 'buy')) continue;
    if (curve.real_quote_reserves < PROBE_FLOOR) continue;
    if (state.maxBuyLamports(mint) < PROBE_STAKE) continue;
    if (plan.spendable < PROBE_STAKE + state.txFeeLamports()) continue;
    probeAwaiting.add(mint);
    lastProbeTime = latestBlockTime;
    plan.committed += 1;
    plan.spendable -= PROBE_STAKE + state.txFeeLamports();
    return {
      side: 'buy',
      client_id: nextTag('p'),
      mint,
      quote_lamports: PROBE_STAKE,
      max_slippage_bps: SLIPPAGE_BPS,
    };
  }
  return null;
}

async function onBatch(state: BotState, batch: Batch): Promise<OrderInput[]> {
  settleFills(state, batch);
  // Spot this batch's band crossings before deciding: a curve counts as a
  // breakout only if it was below 60 SOL last time it was seen and sits
  // inside 60-80 SOL now.
  const crossedNow = new Set<string>();
  for (const curve of state.curves.values()) {
    const prev = lastReserve.get(curve.mint);
    lastReserve.set(curve.mint, curve.real_quote_reserves);
    if (
      prev !== undefined &&
      prev < RIDER_FLOOR &&
      curve.real_quote_reserves >= RIDER_FLOOR &&
      curve.real_quote_reserves <= RIDER_CEILING
    ) {
      crossedNow.add(curve.mint);
    }
  }
  // One shared budget for this batch: exits do not spend, but a rider and a
  // probe decided together must not both claim the last free position slot
  // or the same lamports, or the second one comes back rejected.
  const plan: Plan = {
    committed: state.committedPositionCount(),
    spendable: state.freeCashLamports(),
  };
  const orders: OrderInput[] = [...exitOrders(state)];
  const ride = riderOrder(state, plan, crossedNow);
  if (ride !== null) orders.push(ride);
  const probe = probeOrder(state, plan);
  if (probe !== null) orders.push(probe);
  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({
  onHello(state) {
    console.error(
      `hello: capital ${state.hello.capital.lamports} lamports, ` +
        `max ${state.hello.caps.max_open_positions} positions, ` +
        `latency ${state.hello.latency_slots} slots`,
    );
  },
  onBatch,
  onDone(state) {
    console.error(
      `done: cash ${state.cash} lamports, ${state.positions.size} positions left, ` +
        `${riderFilled.size} riders and ${probeFilled.size} probes filled`,
    );
  },
});
