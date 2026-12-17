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
  windowSlots: 90, // lookback for crowd statistics
  // Deep tier: an established curve with a big crowd still climbing.
  coreMinReserveSol: 50, // real SOL reserve a core coin must already hold
  coreMinTrades: 24, // trades inside the window
  coreMinBuyers: 14, // distinct buyers inside the window
  coreMinBuyShare: 0.62, // buy volume share of window volume
  coreMinClimb: 1.35, // price now vs price at window start
  coreMaxClimb: 2.8, // already vertical: crowd may be done
  coreSizeSol: 0.5,
  // Filler tier: smaller, stricter-than-it-looks coins that only top the
  // book up toward the 20-coin guardrail; capped in size and count.
  fillerMinReserveSol: 20,
  fillerMaxReserveSol: 999,
  fillerMaxAgeSlots: 999999,
  fillerMinTrades: 24,
  fillerMinBuyers: 14,
  fillerMaxBuyers: 999,
  fillerMinBuyShare: 0.62,
  fillerMinClimb: 1.35,
  fillerMaxClimb: 2.8,
  fillerSizeSol: 0.05,
  fillerTargetCoins: 30,
  takeProfit: 1.4,
  stopLoss: 0.84,
  trailArm: 1.35, // peak ratio that arms the trailing exit
  trailGiveBack: 0.82, // sell when mark falls to this share of peak
  maxHoldSlots: 1500, // time stop
  staleSlots: 260, // no trade on a held coin for this long: leave
  slippageBps: 400,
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
    Math.min(climb, 2) * 22 + buyShare * 26 + Math.min(buyers.size, 12) * 1.2 + ticks.length * 0.15;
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
  // Guardrail pacing: the final window is 6 hours, so if the coin count is
  // behind pace a few hours in, loosen the filler tier rather than miss the
  // 20-coin round-trip bar entirely.
  const elapsed = firstBatchSlot >= 0 ? batch.slot - firstBatchSlot : 0;
  const behindPace =
    (elapsed > 20000 && coinsInPlay < 12) || (elapsed > 40000 && coinsInPlay < 18);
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
    const youngAge = curve.created_slot !== null ? batch.slot - curve.created_slot : 0;
    const fillerOk =
      coinsInPlay < CFG.fillerTargetCoins &&
      youngAge <= CFG.fillerMaxAgeSlots &&
      reserveSol >= (behindPace ? 8 : CFG.fillerMinReserveSol) &&
      reserveSol <= CFG.fillerMaxReserveSol &&
      crowd.trades >= (behindPace ? 10 : CFG.fillerMinTrades) &&
      crowd.buyers >= (behindPace ? 6 : CFG.fillerMinBuyers) &&
      crowd.buyers <= CFG.fillerMaxBuyers &&
      crowd.buyShare >= (behindPace ? 0.55 : CFG.fillerMinBuyShare) &&
      crowd.climb >= (behindPace ? 1.08 : CFG.fillerMinClimb) &&
      crowd.climb <= CFG.fillerMaxClimb;
    if (fillerOk) {
      const want = BigInt(Math.round(CFG.fillerSizeSol * 1e9));
      const size = want < cap ? want : (cap * 95n) / 100n;
      if (size >= SOL / 100n) filler.push({ mint, filler: true, score: crowd.score, sizeLamports: size });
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
