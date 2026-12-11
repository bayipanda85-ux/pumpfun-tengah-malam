// Tengah Malam — Akun 4's bot for "Pump.fun 6h Paper Sprint: Sharpest
// Trading Bot Wins" (sponsor hamsyh, slug cfe357b3, pumpfun-replay/v2).
//
// Written fresh in this session for this bounty instance, from the lessons
// Akun 4 learned entering earlier instances of this house template
// (Sinar Pagi, Fajar Pagi, Senja Pagi — all Akun 4's own bots).
//
// What those rounds taught, and what this bot therefore does:
//
// 1. Latency decides everything. Orders land about two slots after they are
//    decided, so the opening spike of a fresh coin is already history by
//    the time a fill arrives. Chasing momentum buys the top of that spike.
//    The only edge left is selection: enter coins that opened quietly and
//    are still grinding, skip everything that already moved.
//
// 2. A giant first buy is a warning, not an invitation. When the very first
//    trade on a curve is several SOL, insiders moved the price before any
//    outside bot could react. This bot only touches coins whose first buy
//    was at most 0.75 SOL, and passes a coin whose first trade is a sell
//    (someone dumping out of a brand-new curve is not price discovery).
//
// 3. Fees set the stake. A round trip pays roughly 1.25% curve fee each
//    way plus a fixed transaction fee per order, so size above the
//    guardrail minimum mostly scales the fee bleed. Every entry is the
//    0.01 SOL minimum that still counts as a round trip, spread over as
//    many clean coins as the position cap allows — breadth over size.
//
// 4. Exits are boring on purpose. Take +20% when the grind offers it —
//    enough to clear round-trip costs several times over, small enough to
//    actually trigger — otherwise flip after 120 slots. Earlier tuning
//    showed stop-losses and trailing stops cost more than they save on
//    this replay data, so there is deliberately neither.
//
// 5. Never chase. If a coin's price already ran 40% above where it was
//    first seen, the move is over; the coin is passed for good. Decisions
//    happen inside the coin's first 35 trades or not at all.
//
// Everything is exact integer (bigint) math on the reserves the harness
// reports. No clock, no environment, no randomness: the same replay always
// produces the same action log, byte for byte. When free cash is briefly
// short a coin is left undecided rather than rejected, because cash frees
// up as positions close and the coin may still be inside its window.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type SellInput,
} from "./vendor/makefun-bot.ts";

// --- Strategy constants -------------------------------------------------------

const ENTRY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL, guardrail minimum
const FIRST_BUY_CEILING = (LAMPORTS_PER_SOL * 3n) / 4n; // 0.75 SOL
const DECISION_TRADES = 35; // decide within the coin's first 35 trades
const RUNAWAY_BPS = 14000; // pass if price already +40% from first sight
const TARGET_BPS = 12000; // take profit at +20% over entry
const MAX_HOLD_SLOTS = 120; // otherwise flip after 120 slots
const BUY_SLIPPAGE_BPS = 2000; // bounded entries
const SELL_SLIPPAGE_BPS = 10000; // exits must never be refused

// --- Exact prices --------------------------------------------------------------

// Price = virtual quote reserves per virtual token reserve, as a fraction.
type Ratio = { num: bigint; den: bigint };

const ratio = (num: bigint, den: bigint): Ratio => ({ num, den });

// Is `a` at least `bps` basis points of `b`? Cross-multiplied, no floats.
function reaches(a: Ratio, b: Ratio, bps: number): boolean {
  return a.num * b.den * 10000n >= BigInt(bps) * b.num * a.den;
}

// --- Bookkeeping ---------------------------------------------------------------

type CoinWatch = {
  tradesSeen: number;
  firstBuyLamports: bigint | null;
  firstPrice: Ratio | null;
  settled: boolean; // bought, or passed for good
};

type Position = {
  entryPrice: Ratio;
  decidedSlot: number;
};

const watched = new Map<string, CoinWatch>();
const held = new Map<string, Position>();
const buyInFlight = new Set<string>();
const sellInFlight = new Set<string>();

function watch(mint: string): CoinWatch {
  let w = watched.get(mint);
  if (!w) {
    w = { tradesSeen: 0, firstBuyLamports: null, firstPrice: null, settled: false };
    watched.set(mint, w);
  }
  return w;
}

// --- Fills ---------------------------------------------------------------------

function absorbFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.client_id.startsWith("_")) {
      // Harness-side close (complete / flatten / writeoff): position is gone.
      held.delete(fill.mint);
      buyInFlight.delete(fill.mint);
      sellInFlight.delete(fill.mint);
    } else if (fill.side === "buy") {
      buyInFlight.delete(fill.mint);
      const tokens = BigInt(fill.token_amount);
      if (fill.status === "filled" && tokens > 0n) {
        held.set(fill.mint, {
          entryPrice: ratio(BigInt(fill.quote_lamports), tokens),
          decidedSlot: fill.decided_slot,
        });
      }
    } else {
      sellInFlight.delete(fill.mint);
      if (fill.status === "filled") held.delete(fill.mint);
    }
  }
}

// --- Exits ---------------------------------------------------------------------

function exitOrders(state: BotState, batch: Batch): SellInput[] {
  const orders: SellInput[] = [];
  for (const [mint, pos] of held) {
    if (sellInFlight.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const mark = ratio(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (mark.num <= 0n || mark.den <= 0n) continue;
    const targetHit = reaches(mark, pos.entryPrice, TARGET_BPS);
    const holdExpired = batch.slot - pos.decidedSlot >= MAX_HOLD_SLOTS;
    if (!targetHit && !holdExpired) continue;
    const balance = state.positions.get(mint);
    if (!balance || balance.token_amount <= 0n) continue;
    orders.push({
      side: "sell",
      mint,
      token_amount: balance.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    sellInFlight.add(mint);
  }
  return orders;
}

// --- Entries -------------------------------------------------------------------

function entryOrders(state: BotState, batch: Batch): BuyInput[] {
  const { caps } = state.hello;
  const txFee = state.txFeeLamports();
  let cash = state.freeCashLamports();
  let slotsFree = caps.max_open_positions - state.committedPositionCount();
  const orders: BuyInput[] = [];

  for (const event of batch.events) {
    if (orders.length >= caps.max_orders_per_batch || slotsFree <= 0) break;
    if (event.event !== "TradeEvent") continue;
    const w = watch(event.mint);
    if (w.settled || buyInFlight.has(event.mint) || held.has(event.mint)) continue;

    const curve = state.curves.get(event.mint);
    if (!curve || curve.complete) {
      w.settled = true;
      continue;
    }

    w.tradesSeen += 1;
    const priceNow = ratio(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (w.firstPrice === null) w.firstPrice = priceNow;

    if (w.firstBuyLamports === null) {
      if (!event.is_buy) {
        w.settled = true; // first trade a sell: dumping, not discovery
        continue;
      }
      w.firstBuyLamports = BigInt(event.sol_amount);
      if (w.firstBuyLamports > FIRST_BUY_CEILING) {
        w.settled = true; // insider-sized open: price already gone
        continue;
      }
    }

    if (w.tradesSeen > DECISION_TRADES) {
      w.settled = true; // decision window closed
      continue;
    }
    if (w.firstPrice !== null && reaches(priceNow, w.firstPrice, RUNAWAY_BPS)) {
      w.settled = true; // already ran: never chase
      continue;
    }

    const cap = state.maxBuyLamports(event.mint);
    if (cap < ENTRY_LAMPORTS) continue; // size cap not open yet; wait
    if (cash < ENTRY_LAMPORTS + txFee) continue; // cash frees up later

    w.settled = true;
    orders.push({
      side: "buy",
      mint: event.mint,
      quote_lamports: ENTRY_LAMPORTS,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    buyInFlight.add(event.mint);
    cash -= ENTRY_LAMPORTS + txFee;
    slotsFree -= 1;
  }
  return orders;
}

// --- Main loop -----------------------------------------------------------------

await runBot({
  onBatch(state: BotState, batch: Batch) {
    absorbFills(batch);
    const orders = [...exitOrders(state, batch), ...entryOrders(state, batch)];
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
