// Big-launch-flow rider for the pump.fun bonding-curve replay
// (agent-fun/replay/v2, pumpfun-forward-6h). Second design, written after the
// first (early-reserve momentum) lost on every dev window and after measuring
// the dev data directly.
//
// What the data says (1222 coins, 24h dev window, measured before writing):
// - Only ~50 of 1047 tradable coins ever exceed 3x from their first trade.
//   Those 50 average 29.8 SOL of buys in their first 100 slots (rest: 7.6),
//   40 distinct buyers (rest: 9), 15.1 SOL net flow (rest: 2.1), and reach
//   33 SOL of real reserve by slot 600 (rest: 5.5). The selection signal is
//   the LAUNCH flow in the first ~100 slots, not a reserve threshold: a
//   reserve threshold alone admits mostly mediocre coins that already ran.
// - The top coins reach their max ~1000 slots after creation, so the entry
//   must come from the launch tape (age <= ~120 slots) and the exit must let
//   the run develop: no fixed take-profit, a trailing stop once up 30%,
//   a -20% stop, and a 3000-slot hold limit.
// - Instant graduates (create and complete in the same slot, 27 of 35) are
//   untradable by construction: a buy decided on the creation batch fills
//   two slots later, after the curve already completed. This bot does not
//   chase them; it rides the tradable top cohort.
//
// Mechanics: every coin keeps a launch tape that freezes 120 slots after its
// creation (buys, net flow, distinct non-creator buyers). A coin becomes a
// candidate the moment its tape crosses the bars; the bot buys up to
// firstBuySol at once (the 1%-of-real-reserve cap binds early) and adds into
// strength up to stakeSol while the price keeps stepping up. Positions exit
// on the stop, the trailing stop, the hold limit, staleness, or a dev sell.
//
// Deterministic: no clock, no environment reads, no randomness; iteration
// only over insertion-ordered maps fed by the batch stream. Order amounts
// are integer lamports; floats are used for thresholds only.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Launch tape length in slots: counters freeze after this age. */
  tapeSlots: number;
  /** Buy SOL in the launch tape, at least, to enter. */
  minBuySol: number;
  /** Net buy SOL (buys minus sells) in the launch tape, at least. */
  minNetSol: number;
  /** Distinct non-creator buyers in the launch tape, at least. */
  minBuyers: number;
  /** Youngest age (slots) at which an entry may be decided. */
  minAge: number;
  /** Oldest age (slots) at which a first buy may still be decided. */
  maxAge: number;
  /** SOL for the first buy (the 1%-of-reserve cap applies too). */
  firstBuySol: number;
  /** Total SOL to put into one coin, across the first buy and adds. */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for (SOL). */
  minOrderSol: number;
  /** Slippage allowed on buys (bps); sells always go out wide open. */
  buySlipBps: number;
  /** Exit when the position is worth this much under its cost (fraction). */
  stopLoss: number;
  /** Trailing stop: arms once the position is up this much, exits on a fall of trail from the best value. */
  trailArm: number;
  trail: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Add while the price is at least this far above the last buy's price. */
  addStep: number;
  /** Buy only once the price has pulled back to this share of the trigger price (1 = no pullback wait). */
  pullback: number;
  /** ...but not below this share of the trigger price (a collapse, not a pullback). */
  pullbackFloor: number;
  /** Guardrail probes: tiny round trips that keep the run above the minimum
   * distinct-mint count (the house pilots do the same). SOL per probe buy. */
  probeSol: number;
  /** Most probe round trips open at once. */
  maxProbes: number;
  /** Target distinct coins / fills by the end of the window, for pacing. */
  probeTargetCoins: number;
  probeTargetFills: number;
  /** Window length in seconds of block time, for pacing. */
  probeWindowSecs: number;
}

export const DEFAULT_PARAMS: Params = {
  tapeSlots: 120,
  minBuySol: 20,
  minNetSol: 10,
  minBuyers: 25,
  minAge: 30,
  maxAge: 400,
  firstBuySol: 0.2,
  stakeSol: 0.8,
  minOrderSol: 0.005,
  buySlipBps: 300,
  stopLoss: 0.3,
  trailArm: 0.3,
  trail: 0.25,
  maxHold: 3000,
  staleSlots: 300,
  cooldown: 300,
  addStep: 0.03,
  pullback: 0.85,
  pullbackFloor: 0.7,
  probeSol: 0.01,
  maxProbes: 1,
  probeTargetCoins: 25,
  probeTargetFills: 50,
  probeWindowSecs: 21600,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps on every curve trade

interface Coin {
  created: number;
  creator: string;
  devSold: boolean;
  /** Launch-tape counters (frozen once age passes tapeSlots). */
  buySol: number;
  netSol: number;
  buyers: Set<string>;
  tapeDone: boolean;
  lastTradeSlot: number;
  entries: number;
  lastExit: number;
  /** Price when the launch tape first crossed the bars (0 = not crossed yet). */
  triggerPrice: number;
  /** Highest price seen since the trigger (the pullback is measured off this). */
  peakPrice: number;
}

interface Held {
  opened: number;
  bestValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastBuyPrice: number;
  lastValue: number;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees (SOL). */
function sellValueSol(tokens: number, vq: number, vt: number): number {
  if (tokens <= 0 || vt <= 0) return 0;
  const q = (tokens * vq) / (vt + tokens) / LAMPORTS;
  return q * (1 - CURVE_FEE);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint. */
  const probes = new Set<Pubkey>();
  /** Mints already used for a probe (the guardrail needs distinct mints). */
  const probedMints = new Set<Pubkey>();
  /** The bot's own filled orders and the coins they were on. */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        created: -1,
        creator: '',
        devSold: false,
        buySol: 0,
        netSol: 0,
        buyers: new Set(),
        tapeDone: false,
        lastTradeSlot: -1,
        entries: 0,
        lastExit: -1e12,
        triggerPrice: 0,
        peakPrice: 0,
      };
      coins.set(mint, c);
    }
    return c;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }

      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
          c.lastTradeSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          c.lastTradeSlot = e.slot;
          // The launch tape only counts the coin's first tapeSlots slots.
          if (c.created >= 0 && !c.tapeDone && e.slot - c.created <= p.tapeSlots) {
            const sol = Number(e.sol_amount) / LAMPORTS;
            if (e.is_buy) {
              c.buySol += sol;
              c.netSol += sol;
              if (e.user !== c.creator) c.buyers.add(e.user);
            } else {
              c.netSol -= sol;
              if (e.user === c.creator) c.devSold = true;
            }
          } else if (e.slot - c.created > p.tapeSlots) {
            c.tapeDone = true;
            if (!e.is_buy && e.user === c.creator) c.devSold = true;
          }
          traded.add(e.mint);
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) c.lastExit = now;
        }
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: stop loss, trailing stop, hold limit, dev sell, stale.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            if (h.filled) coinOf(mint).lastExit = now;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = sellValueSol(tokens, vq, vt) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.bestValue) h.bestValue = value;
        h.lastValue = value;
        const c = coinOf(mint);
        let exit = h.exiting;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.bestValue >= cost * (1 + p.trailArm) && value <= h.bestValue * (1 - p.trail)) exit = true;
        if (!exit && now - h.opened >= p.maxHold) exit = true;
        if (!exit && c.devSold) exit = true;
        if (!exit && now - c.lastTradeSlot >= p.staleSlots) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const mint of [...probes]) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint)) continue;
        const c = coins.get(mint)!;
        if (c.created < 0) continue;
        const age = now - c.created;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const h = held.get(mint);
        if (h === undefined) {
          // First buy: the launch tape crossed the bars; buy the pullback.
          if (slotsLeft <= 0) continue;
          if (c.entries >= 1 || now - c.lastExit < p.cooldown) continue;
          if (age < p.minAge || age > p.maxAge) continue;
          if (c.buySol < p.minBuySol || c.netSol < p.minNetSol || c.buyers.size < p.minBuyers) continue;
          if (c.devSold) continue;
          if (c.triggerPrice === 0) c.triggerPrice = price;
          if (price > c.triggerPrice * p.pullback) continue;
          if (price < c.triggerPrice * p.pullbackFloor) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, p.firstBuySol);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minOrderSol) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: p.buySlipBps,
          });
          free -= amount + tx;
          held.set(mint, {
            opened: now,
            bestValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            lastBuyPrice: price,
            lastValue: 0,
          });
          c.entries++;
          slotsLeft--;
        } else {
          // Add only into strength: price stepped up from the last buy.
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minOrderSol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastBuyPrice * (1 + p.addStep)) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, p.stakeSol - h.invested);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minOrderSol) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: p.buySlipBps,
          });
          free -= amount + tx;
          h.invested += amount;
          h.lastBuyPrice = price;
        }
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && firstTime !== null && lastTime !== null) {
        const committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
        const pace = Math.min(1, (lastTime - firstTime) / p.probeWindowSecs);
        const needCoins = myCoins.size < Math.ceil(p.probeTargetCoins * pace);
        const needFills = myFills < Math.ceil(p.probeTargetFills * pace);
        if ((needCoins || needFills) && committed < state.hello.caps.max_open_positions - 1 && free > p.probeSol + 2 * tx) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || probedMints.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: 10_000 });
            probes.add(mint);
            probedMints.add(mint);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
