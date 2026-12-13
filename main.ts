// Capital-preservation pump.fun replay bot.
//
// Idea: most new coins die fast, so do not snipe launches. Only buy a coin
// that has already survived a long stretch, built a real SOL reserve in a
// middle band (not dust, not already huge), and is still taking in net SOL
// from a broad set of buyers. One fixed-size entry per coin, never pyramid,
// and leave on a take-profit, a trailing stop, a hard stop-loss, or a time
// stop. Cash that never finds a qualifying coin simply stays cash.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
// Entry gates.
const MIN_AGE_SLOTS = 3000; // survival gate
const MIN_RESERVE = 8n * SOL;
const MAX_RESERVE = 70n * SOL;
const WINDOW_SLOTS = 1500; // sustained-inflow lookback
const MIN_NET_INFLOW = 1_500_000_000n; // 1.5 SOL net over the window
const MIN_BUY_SHARE = 0.62;
const MIN_BUYERS = 6;
const ENTRY_LAMPORTS = 200_000_000n; // one 0.2 SOL entry per coin
const MIN_ENTRY_LAMPORTS = 50_000_000n; // below this the size cap makes it dust
// Exit gates.
const TAKE_PROFIT = 1.2;
const TRAIL_ARM = 1.08; // trailing stop arms after +8%
const TRAIL_GIVEBACK = 0.93; // and exits 7% below the peak mark
const STOP_LOSS = 0.87;
const TIME_STOP_SLOTS = 7500;
const STALE_SLOTS = 1500; // no trades for this long while not in profit

interface Trade {
  slot: number;
  buy: bigint;
  sell: bigint;
  user: string;
}

interface Coin {
  firstSeen: number;
  lastTrade: number;
  trades: Trade[];
}

interface Held {
  entrySlot: number;
  peak: number;
  sellPending: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const traded = new Set<string>(); // one entry per coin, ever
const buyPending = new Set<string>();

function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { firstSeen: slot, lastTrade: slot, trades: [] };
    coins.set(mint, c);
  }
  return c;
}

// Net inflow, buy share and distinct buyers over the trailing window, plus
// a check that the inflow is sustained rather than one burst: both halves
// of the window must be net positive.
function inflow(c: Coin, slot: number) {
  let buy = 0n;
  let sell = 0n;
  let earlyNet = 0n;
  let lateNet = 0n;
  const buyers = new Set<string>();
  const half = slot - WINDOW_SLOTS / 2;
  for (const t of c.trades) {
    if (t.slot <= slot - WINDOW_SLOTS) continue;
    buy += t.buy;
    sell += t.sell;
    if (t.buy > 0n) buyers.add(t.user);
    if (t.slot <= half) earlyNet += t.buy - t.sell;
    else lateNet += t.buy - t.sell;
  }
  const total = buy + sell;
  return {
    net: buy - sell,
    share: total > 0n ? Number(buy) / Number(total) : 0,
    buyers: buyers.size,
    sustained: earlyNet > 0n && lateNet > 0n,
  };
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    // Track fills: a filled buy starts the holding clock, a rejected or
    // failed buy frees the coin only if we never actually held it (it still
    // counts as our one attempt, so it stays in `traded`).
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        buyPending.delete(f.mint);
        if (f.status === 'filled' && !held.has(f.mint)) {
          held.set(f.mint, { entrySlot: f.decided_slot, peak: 1, sellPending: false });
        }
      } else {
        const h = held.get(f.mint);
        if (h) h.sellPending = false;
        if (f.status === 'filled') held.delete(f.mint);
      }
    }

    // Record this batch's trades; prune old window data as we go.
    const active = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coin(e.mint, e.slot);
      } else if (e.event === 'TradeEvent') {
        const c = coin(e.mint, e.slot);
        const amount = BigInt(e.quote_amount);
        c.lastTrade = e.slot;
        c.trades.push({
          slot: e.slot,
          buy: e.is_buy ? amount : 0n,
          sell: e.is_buy ? 0n : amount,
          user: e.user,
        });
        while (c.trades.length && c.trades[0].slot <= slot - WINDOW_SLOTS) c.trades.shift();
        active.add(e.mint);
      }
    }

    // Exits first: they free position slots and lock in or cut losses.
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint) ?? { entrySlot: slot, peak: 1, sellPending: false };
      held.set(mint, h);
      if (h.sellPending) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || curve.virtual_token_reserves === 0n) continue;
      const mark =
        (Number(pos.token_amount) * Number(curve.virtual_quote_reserves)) /
        Number(curve.virtual_token_reserves);
      const ratio = mark / Number(pos.cost_lamports);
      if (ratio > h.peak) h.peak = ratio;
      const c = coins.get(mint);
      const stale = c !== undefined && slot - c.lastTrade > STALE_SLOTS && ratio < 1.05;
      const reserveGone = curve.real_quote_reserves < 3n * SOL;
      if (
        ratio >= TAKE_PROFIT ||
        (h.peak >= TRAIL_ARM && ratio <= h.peak * TRAIL_GIVEBACK) ||
        ratio <= STOP_LOSS ||
        slot - h.entrySlot >= TIME_STOP_SLOTS ||
        stale ||
        reserveGone
      ) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 1500,
        });
        h.sellPending = true;
      }
    }

    // Entries: only coins that traded in this batch can newly qualify.
    let committed = state.committedPositionCount();
    for (const mint of active) {
      if (orders.length >= 16) break;
      if (committed >= state.hello.caps.max_open_positions) break;
      if (traded.has(mint) || held.has(mint) || buyPending.has(mint)) continue;
      const curve = state.curves.get(mint);
      const c = coins.get(mint);
      if (!curve || !c || curve.complete) continue;
      const age = slot - (curve.created_slot ?? c.firstSeen);
      if (age < MIN_AGE_SLOTS) continue;
      if (curve.real_quote_reserves < MIN_RESERVE) continue;
      if (curve.real_quote_reserves > MAX_RESERVE) continue;
      const flow = inflow(c, slot);
      if (flow.net < MIN_NET_INFLOW) continue;
      if (flow.share < MIN_BUY_SHARE) continue;
      if (flow.buyers < MIN_BUYERS) continue;
      if (!flow.sustained) continue;
      // Respect the per-reply size cap (a share of the real reserve).
      const cap = (state.maxBuyLamports(mint) * 98n) / 100n;
      const size = ENTRY_LAMPORTS < cap ? ENTRY_LAMPORTS : cap;
      if (size < MIN_ENTRY_LAMPORTS) continue;
      if (state.freeCashLamports() < size + state.txFeeLamports()) continue;
      orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: 800 });
      traded.add(mint);
      buyPending.add(mint);
      committed += 1;
    }

    return orders;
  },
});
