// Arus Senja — broad-crowd momentum on deep pump.fun curves, mechanical exits.
// Idea: most launches die; the ones with a deep real reserve, many distinct
// recent buyers and a rising curve price still have a crowd to sell into.
// A small capped filler tier keeps the 20-coin round-trip guardrail fed
// without letting weak coins dominate the book. Deterministic: no clock,
// no randomness, every decision from batch data alone.
import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// --- tunable configuration (revised between dev grades) ---
const CFG = {
  windowSlots: 150, // lookback for crowd statistics
  coreMinReserveSol: 42, // real SOL reserve a core coin must already hold
  coreMinTrades: 26, // trades inside the window
  coreMinBuyers: 15, // distinct buyers inside the window
  coreMinBuyShare: 0.62, // buy volume share of window volume
  coreMinClimb: 1.18, // price now vs price at window start
  coreMaxClimb: 3.2, // already vertical: crowd may be done
  coreSizeSol: 0.45,
  fillerMinReserveSol: 9,
  fillerMinTrades: 13,
  fillerMinBuyers: 8,
  fillerMinBuyShare: 0.58,
  fillerMinClimb: 1.06,
  fillerMaxClimb: 2.4,
  fillerSizeSol: 0.085,
  fillerTargetCoins: 30, // stop filler once this many coins are in play/done
  takeProfit: 1.38, // mark value / cost
  stopLoss: 0.8,
  trailArm: 1.16, // peak ratio that arms the trailing exit
  trailGiveBack: 0.9, // sell when mark falls to this share of peak
  maxHoldSlots: 1100, // time stop (~7 minutes of slots)
  staleSlots: 260, // no trade on a held coin for this long: leave
  slippageBps: 900,
  cashFloorSol: 0.6,
};

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  ticks: Tick[];
  firstSlot: number;
  lastTradeSlot: number;
  lastPrice: number;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  filler: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const boughtEver = new Set<string>();
const soldEver = new Set<string>();
const pendingTier = new Map<string, boolean>(); // mint -> isFiller
let firstBatchSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function ingest(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      pendingTier.delete(fill.mint);
      continue;
    }
    if (fill.side === 'buy') {
      boughtEver.add(fill.mint);
      if (!held.has(fill.mint)) {
        held.set(fill.mint, {
          entrySlot: batch.slot,
          peakRatio: 1,
          filler: pendingTier.get(fill.mint) ?? false,
        });
      }
      pendingTier.delete(fill.mint);
    } else if (!fill.client_id.startsWith('_')) {
      soldEver.add(fill.mint);
      held.delete(fill.mint);
    }
  }
  for (const event of batch.events) {
    if (event.event !== 'TradeEvent') continue;
    let coin = coins.get(event.mint);
    if (!coin) {
      coin = { ticks: [], firstSlot: event.slot, lastTradeSlot: event.slot, lastPrice: 0 };
      coins.set(event.mint, coin);
    }
    const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
    coin.ticks.push({
      slot: event.slot,
      buy: event.is_buy,
      sol: Number(BigInt(event.quote_amount)) / 1e9,
      user: event.user,
      price,
    });
    coin.lastTradeSlot = event.slot;
    if (price > 0) coin.lastPrice = price;
    const cutoff = batch.slot - CFG.windowSlots;
    while (coin.ticks.length > 0 && coin.ticks[0].slot < cutoff) coin.ticks.shift();
  }
}

interface Crowd {
  trades: number;
  buyers: number;
  buyShare: number;
  climb: number;
  score: number;
}

function crowdOf(coin: Coin): Crowd | null {
  const ticks = coin.ticks;
  if (ticks.length < 6) return null;
  let buyVol = 0;
  let sellVol = 0;
  const buyers = new Set<string>();
  for (const tick of ticks) {
    if (tick.buy) {
      buyVol += tick.sol;
      buyers.add(tick.user);
    } else {
      sellVol += tick.sol;
    }
  }
  const total = buyVol + sellVol;
  if (total <= 0) return null;
  const startPrice = ticks[0].price;
  const climb = startPrice > 0 && coin.lastPrice > 0 ? coin.lastPrice / startPrice : 1;
  const buyShare = buyVol / total;
  const score =
    buyers.size * 2 + ticks.length * 0.35 + buyShare * 30 + Math.min(climb, 2.5) * 8;
  return { trades: ticks.length, buyers: buyers.size, buyShare, climb, score };
}

function pendingMints(state: BotState): Set<string> {
  const mints = new Set<string>();
  for (const pending of state.pending.values()) mints.add(pending.order.mint);
  return mints;
}

function exitOrders(state: BotState, batch: Batch, busy: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, position] of state.positions) {
    if (busy.has(mint)) continue;
    const curve = state.curves.get(mint);
    const meta = held.get(mint) ?? { entrySlot: batch.slot, peakRatio: 1, filler: false };
    held.set(mint, meta);
    let ratio = 1;
    if (curve && position.cost_lamports > 0n) {
      const mark = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      ratio = (Number(position.token_amount) * mark) / Number(position.cost_lamports);
    }
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;
    const coin = coins.get(mint);
    const stale = coin !== undefined && batch.slot - coin.lastTradeSlot > CFG.staleSlots;
    const aged = batch.slot - meta.entrySlot > CFG.maxHoldSlots;
    const trailing =
      meta.peakRatio >= CFG.trailArm && ratio <= meta.peakRatio * CFG.trailGiveBack;
    if (
      ratio >= CFG.takeProfit ||
      ratio <= CFG.stopLoss ||
      trailing ||
      aged ||
      stale ||
      (curve?.complete ?? false)
    ) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: CFG.slippageBps,
      });
      busy.add(mint);
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  filler: boolean;
  score: number;
  sizeLamports: bigint;
}

function entryCandidates(state: BotState, batch: Batch, busy: Set<string>): Candidate[] {
  const core: Candidate[] = [];
  const filler: Candidate[] = [];
  const coinsInPlay = new Set([...boughtEver, ...state.positions.keys()]).size;
  for (const [mint, coin] of coins) {
    if (busy.has(mint) || state.positions.has(mint) || soldEver.has(mint)) continue;
    if (batch.slot - coin.lastTradeSlot > 18) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const reserveSol = Number(curve.real_quote_reserves) / 1e9;
    const crowd = crowdOf(coin);
    if (!crowd) continue;
    const cap = state.maxBuyLamports(mint);
    if (cap < SOL / 50n) continue;
    const coreOk =
      reserveSol >= CFG.coreMinReserveSol &&
      crowd.trades >= CFG.coreMinTrades &&
      crowd.buyers >= CFG.coreMinBuyers &&
      crowd.buyShare >= CFG.coreMinBuyShare &&
      crowd.climb >= CFG.coreMinClimb &&
      crowd.climb <= CFG.coreMaxClimb;
    if (coreOk) {
      const want = BigInt(Math.round(CFG.coreSizeSol * 1e9));
      const size = want < cap ? want : (cap * 95n) / 100n;
      if (size >= SOL / 8n) core.push({ mint, filler: false, score: crowd.score, sizeLamports: size });
      continue;
    }
    const fillerOk =
      coinsInPlay < CFG.fillerTargetCoins &&
      reserveSol >= CFG.fillerMinReserveSol &&
      crowd.trades >= CFG.fillerMinTrades &&
      crowd.buyers >= CFG.fillerMinBuyers &&
      crowd.buyShare >= CFG.fillerMinBuyShare &&
      crowd.climb >= CFG.fillerMinClimb &&
      crowd.climb <= CFG.fillerMaxClimb;
    if (fillerOk) {
      const want = BigInt(Math.round(CFG.fillerSizeSol * 1e9));
      const size = want < cap ? want : (cap * 95n) / 100n;
      if (size >= SOL / 20n) filler.push({ mint, filler: true, score: crowd.score, sizeLamports: size });
    }
  }
  core.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  filler.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return [...core, ...filler];
}

await runBot({
  onBatch(state, batch) {
    if (firstBatchSlot < 0) firstBatchSlot = batch.slot;
    ingest(batch);
    const busy = pendingMints(state);
    const orders = exitOrders(state, batch, busy);
    const maxOpen = state.hello.caps.max_open_positions;
    let committed = state.committedPositionCount();
    // Sells sent this batch free their slot only after they fill; stay
    // conservative and count committed positions as they stand.
    let freeCash = state.freeCashLamports();
    const floor = BigInt(Math.round(CFG.cashFloorSol * 1e9));
    for (const candidate of entryCandidates(state, batch, busy)) {
      if (orders.length >= 8 || committed >= maxOpen) break;
      if (candidate.filler && committed >= maxOpen - 1) continue; // keep a core slot
      if (freeCash - candidate.sizeLamports < floor) continue;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: candidate.sizeLamports,
        max_slippage_bps: CFG.slippageBps,
      });
      pendingTier.set(candidate.mint, candidate.filler);
      busy.add(candidate.mint);
      committed += 1;
      freeCash -= candidate.sizeLamports + state.txFeeLamports();
    }
    return orders;
  },
});
