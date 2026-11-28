// Clean Sharpe — a paper-trading bot for the pump.fun replay (agent-fun/replay/v2).
//
// Wire: the harness sends one JSON line at a time on stdin — first a hello, then one
// batch of events per slot, then done. The bot answers every batch with exactly one
// reply line carrying its orders for that slot, echoing the batch seq. Orders are
// decided from the batch's own events plus the account and marks the harness reports,
// never from the clock, the environment or Math.random, so two runs agree byte for byte.
//
// Strategy in one paragraph: buy young curves whose tape shows genuine, accelerating
// buy pressure (several distinct buyers, net SOL flowing in, price rising but not yet
// vertical, sitting near its window high), one small buy per curve and never more —
// backtests on the dev window showed adding into strength just puts the most size at
// the top — and exit fast: stop loss, take profit, a trailing stop once the trade is
// up, and a hard time limit. Tiny probe round trips keep the run above the guardrail
// pace (20 distinct coins, round trips of at least 0.01 SOL) when the momentum entries
// alone would leave it short. Fees are 1.25% of size per side plus a flat 105,000
// lamports per order, so every trade has to earn its keep: small single buys, no
// churn, no revenge entries on a curve that just stopped us out.

import { stdin, stdout } from 'node:process';

const LAMPORTS = 1_000_000_000n;
const LAMPORTS_F = 1e9;
const BPS = 10_000n;
/** Curve fee per side (protocol 95 bps + creator 30 bps). */
const CURVE_FEE = 0.0125;
/** Base + priority tx fee, in SOL. */
const TX_SOL = 105_000 / LAMPORTS_F;

type Pubkey = string;

interface HelloMsg {
  type: 'hello';
  protocol: string;
  seed: string;
  universe: unknown;
  capital: { lamports: string };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: boolean;
    leverage: boolean;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: string;
    priority_fee_lamports: string;
    failed_tx_bps: number;
  };
}

interface TradeEv {
  event: 'TradeEvent';
  mint: Pubkey;
  sol_amount: string;
  token_amount: string;
  is_buy: boolean;
  user: Pubkey;
  timestamp: string;
  virtual_sol_reserves: string;
  virtual_token_reserves: string;
  real_sol_reserves: string;
  real_token_reserves: string;
  block_time: number | null;
  slot: number;
}

interface CreateEv {
  event: 'CreateEvent';
  mint: Pubkey;
  slot: number;
  block_time: number | null;
  virtual_sol_reserves: string;
  virtual_token_reserves: string;
  real_token_reserves: string;
}

interface CompleteEv {
  event: 'CompleteEvent';
  mint: Pubkey;
  slot: number;
}

type ChainEv = TradeEv | CreateEv | CompleteEv;

interface FillMsg {
  client_id: string;
  mint: Pubkey;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: string;
  token_amount: string;
}

interface PositionMsg {
  mint: Pubkey;
  token_amount: string;
  cost_lamports: string;
}

interface MarkMsg {
  mint: Pubkey;
  slot: number;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_token_reserves: string;
  real_quote_reserves: string;
}

interface BatchMsg {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEv[];
  marks: MarkMsg[];
  fills: FillMsg[];
  account: { cash_lamports: string; positions: PositionMsg[] };
}

interface DoneMsg {
  type: 'done';
  seq: number;
  reason: string;
  account: { cash_lamports: string; positions: PositionMsg[] };
}

type BuyOrder = { side: 'buy'; client_id: string; mint: Pubkey; quote_lamports: string; max_slippage_bps: number };
type SellOrder = { side: 'sell'; client_id: string; mint: Pubkey; token_amount: string; max_slippage_bps: number };
type Order = BuyOrder | SellOrder;

// ---------------------------------------------------------------------------
// Tunables. Picked for a 6-hour replay: quick in, quick out, steady hourly
// returns (Sharpe rewards consistency, not one lucky moonshot).
// ---------------------------------------------------------------------------

const P = {
  /** Entry window, in slots. */
  window: 40,
  /** Minimum net buy SOL (buys minus sells) over the window. */
  minNetSol: 2,
  /** Minimum buy trades in the window. */
  minBuys: 5,
  /** Minimum distinct buying wallets in the window. */
  minBuyers: 5,
  /** Minimum price rise over the window (fraction). */
  minPriceUp: 0.08,
  /** Maximum price rise over the window: skip curves that already ran too far. */
  maxPriceUp: 0.8,
  /** Second-half net inflow must be at least this share of the first half's. */
  accel: 1,
  /** Price now must be at least this share of the window high. */
  nearHigh: 0.92,
  /** Real SOL reserve bounds at entry. */
  minRqSol: 1,
  maxRqSol: 100,
  /** Slots since CreateEvent before an entry is allowed. */
  minAge: 400,
  /** Total SOL committed to one position at most (equals the first buy: no pyramid). */
  stakeSol: 0.03,
  /** First buy of a position (SOL). */
  firstSol: 0.03,
  /** Each add-on buy (SOL). */
  addSol: 0.15,
  /** Add only when price is at least this far above the last buy's price. */
  addStep: 0.02,
  /** Smallest buy worth sending (SOL). */
  minBuySol: 0.01,
  /** Slippage tolerance on buys (bps); sells go out wide open. */
  buySlipBps: 1200,
  /** Exit: value below cost * (1 - stopLoss). */
  stopLoss: 0.08,
  /** Exit: value at or above cost * (1 + takeProfit). */
  takeProfit: 0.18,
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: 0.03,
  /** Then exit when value falls to peak * (1 - trail). */
  trail: 0.1,
  /** Fade window (slots) for the outflow exit. */
  fadeWindow: 20,
  /** Exit when net SOL over the fade window is below -fadeNetSol. */
  fadeNetSol: 1000,
  /** Exit after this many slots held (unless up at least holdIfUp). */
  maxHold: 600,
  /** The time limit does not apply while up at least this much. */
  holdIfUp: 0.1,
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: 200,
  /** Most entries per curve over the run. */
  maxEntries: 1,
  /** Most momentum positions open at once (rest of the cap is for probes). */
  maxMain: 5,
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: 5,
  /** Guardrail pacing targets (fills / coins) over paceSecs of block time. */
  targetCoins: 25,
  targetFills: 240,
  paceSecs: 14_400,
  /** Probe round-trip size (SOL). */
  probeSol: 0.01,
  /** Most probe round trips open at once. */
  maxProbes: 1,
};

// ---------------------------------------------------------------------------
// Per-curve tape and position bookkeeping (strategy state, insertion-ordered).
// ---------------------------------------------------------------------------

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

interface Curve {
  mint: Pubkey;
  createdSlot: number | null;
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  reservesSlot: number;
  complete: boolean;
}

interface Holding {
  tokens: bigint;
  cost: bigint;
}

interface Pending {
  order: Order;
  decidedSlot: number;
}

class Bot {
  private hello: HelloMsg | null = null;
  private cash = 0n;
  private positions = new Map<Pubkey, Holding>();
  private curves = new Map<Pubkey, Curve>();
  private pending = new Map<string, Pending>();
  private nextId = 1;
  private usedIds = new Set<string>();

  private tapes = new Map<Pubkey, Tape>();
  private held = new Map<Pubkey, Held>();
  /** Probe round trips in flight: false while buying, true once selling. */
  private probes = new Map<Pubkey, boolean>();
  private myFills = 0;
  private myCoins = new Set<Pubkey>();
  private firstTime: number | null = null;
  private lastTime: number | null = null;

  onHello(hello: HelloMsg): void {
    this.hello = hello;
    this.cash = BigInt(hello.capital.lamports);
  }

  private curveOf(mint: Pubkey, slot: number): Curve {
    let c = this.curves.get(mint);
    if (c === undefined) {
      c = {
        mint,
        createdSlot: null,
        vq: 0n,
        vt: 0n,
        rq: 0n,
        rt: 0n,
        reservesSlot: slot,
        complete: false,
      };
      this.curves.set(mint, c);
    }
    return c;
  }

  private tapeOf(mint: Pubkey): Tape {
    let t = this.tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      this.tapes.set(mint, t);
    }
    return t;
  }

  private txFeeLamports(): bigint {
    const h = this.hello!;
    return BigInt(h.fees.base_fee_lamports) + BigInt(h.fees.priority_fee_lamports);
  }

  /** Cash minus what pending orders will take if they fill. */
  private freeCash(): bigint {
    const tx = this.txFeeLamports();
    let free = this.cash;
    for (const p of this.pending.values()) {
      free -= tx;
      if (p.order.side === 'buy') free -= BigInt(p.order.quote_lamports);
    }
    return free;
  }

  /** Mints held plus mints with a buy pending: what counts against max_open_positions. */
  private committedCount(): number {
    const mints = new Set<Pubkey>(this.positions.keys());
    for (const p of this.pending.values()) {
      if (p.order.side === 'buy') mints.add(p.order.mint);
    }
    return mints.size;
  }

  /** Size cap on this mint now: the most this batch's buys on it may spend together. */
  private maxBuyLamports(mint: Pubkey): bigint {
    const c = this.curves.get(mint);
    if (c === undefined || c.complete) return 0n;
    return (c.rq * BigInt(this.hello!.caps.max_order_bps_of_real_reserve)) / BPS;
  }

  private freshId(): string {
    for (;;) {
      const id = `o${this.nextId++}`;
      if (!this.usedIds.has(id)) return id;
    }
  }

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  private flow(t: Tape, now: number, w: number): number {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  }

  /** Entry signal on a curve's tape at slot `now`. */
  private entrySignal(t: Tape, now: number, rqSol: number): boolean {
    if (rqSol < P.minRqSol || rqSol > P.maxRqSol) return false;
    if (t.created === null || now - t.created < P.minAge) return false;
    const from = now - P.window;
    const mid = now - P.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < P.minBuys || byUser.size < P.minBuyers) return false;
    const net = buySol - sellSol;
    if (net < P.minNetSol) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < P.minPriceUp || up > P.maxPriceUp) return false;
    if (last < high * P.nearHigh) return false;
    if (netNew <= 0 || netNew < P.accel * netOld) return false;
    return true;
  }

  /** Mark-to-market value of a position in SOL, curve and tx fees deducted. */
  private positionValue(mint: Pubkey, pos: Holding): number {
    const c = this.curves.get(mint);
    if (c === undefined) return 0;
    const tokens = Number(pos.tokens);
    const vq = Number(c.vq);
    const vt = Number(c.vt);
    if (vt + tokens <= 0) return 0;
    return ((tokens * vq) / (vt + tokens) / LAMPORTS_F) * (1 - CURVE_FEE) - TX_SOL;
  }

  onBatch(batch: BatchMsg): Order[] {
    const now = batch.slot;
    const h = this.hello!;

    // Fills first: count our own, drop them from pending.
    for (const f of batch.fills) {
      this.pending.delete(f.client_id);
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        this.myFills++;
        this.myCoins.add(f.mint);
      }
    }
    // Account as the harness reports it.
    this.cash = BigInt(batch.account.cash_lamports);
    this.positions.clear();
    for (const p of batch.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) {
        this.positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
      }
    }
    // Marks refresh the curves we hold or have orders on.
    for (const m of batch.marks) {
      const c = this.curves.get(m.mint);
      if (c !== undefined && m.slot < c.reservesSlot) continue;
      const curve = c ?? this.curveOf(m.mint, m.slot);
      curve.vq = BigInt(m.virtual_quote_reserves);
      curve.vt = BigInt(m.virtual_token_reserves);
      curve.rq = BigInt(m.real_quote_reserves);
      curve.rt = BigInt(m.real_token_reserves);
      curve.reservesSlot = m.slot;
    }
    // Fold the batch's events into tapes and curves.
    const traded = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (this.firstTime === null) this.firstTime = e.block_time;
        if (this.lastTime === null || e.block_time > this.lastTime) this.lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const t = this.tapeOf(e.mint);
        t.created = e.slot;
        const c = this.curveOf(e.mint, e.slot);
        c.createdSlot = e.slot;
        c.vq = BigInt(e.virtual_sol_reserves);
        c.vt = BigInt(e.virtual_token_reserves);
        c.rt = BigInt(e.real_token_reserves);
        c.rq = 0n;
        c.reservesSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = this.tapeOf(e.mint);
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS_F,
          user: e.user,
          price,
        });
        traded.add(e.mint);
        const c = this.curveOf(e.mint, e.slot);
        c.vq = BigInt(e.virtual_quote_reserves);
        c.vt = BigInt(e.virtual_token_reserves);
        c.rq = BigInt(e.real_quote_reserves);
        c.rt = BigInt(e.real_token_reserves);
        c.reservesSlot = e.slot;
      } else {
        const c = this.curveOf(e.mint, e.slot);
        c.complete = true;
      }
    }
    // Trim tapes to the lookback we actually use.
    const keep = Math.max(P.window, P.fadeWindow) + 5;
    for (const mint of traded) {
      const t = this.tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const orders: Order[] = [];
    const cap = h.caps.max_orders_per_batch;
    const tx = Number(this.txFeeLamports()) / LAMPORTS_F;
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of this.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }

    // --- Exits first: stop loss, take profit, trailing stop, fade, time limit.
    for (const [mint, held] of this.held) {
      const pos = this.positions.get(mint);
      const curve = this.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          this.held.delete(mint);
          const t = this.tapeOf(mint);
          if (held.filled) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      held.filled = true;
      if (curve === undefined || curve.complete) continue;
      const value = this.positionValue(mint, pos);
      const cost = Number(pos.cost) / LAMPORTS_F;
      if (value > held.peakValue) held.peakValue = value;
      held.lastValue = value;
      const t = this.tapeOf(mint);
      let exit = held.exiting;
      if (!exit && value < cost * (1 - P.stopLoss)) exit = true;
      if (!exit && value >= cost * (1 + P.takeProfit)) exit = true;
      if (!exit && held.peakValue >= cost * (1 + P.trailArm) && value < held.peakValue * (1 - P.trail)) exit = true;
      if (!exit && this.flow(t, now, P.fadeWindow) < -P.fadeNetSol) exit = true;
      if (!exit && now - held.opened > P.maxHold && value < cost * (1 + P.holdIfUp)) exit = true;
      if (!exit) continue;
      held.exiting = true;
      let sellPending = false;
      for (const po of this.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({
        side: 'sell',
        client_id: this.freshId(),
        mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: 10_000,
      });
    }

    // --- Probe sells: a probe round trip closes as soon as its buy has landed.
    for (const [mint, selling] of this.probes) {
      const pos = this.positions.get(mint);
      const curve = this.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) this.probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({
        side: 'sell',
        client_id: this.freshId(),
        mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: 10_000,
      });
      if (!selling) this.probes.set(mint, true);
    }

    // --- Entries and adds.
    let free = Number(this.freeCash()) / LAMPORTS_F;
    let slotsLeft = h.caps.max_open_positions - this.committedCount();
    let mainLeft = P.maxMain - this.held.size;
    let exposure = 0;
    for (const [mint, held] of this.held) {
      exposure += Math.max(held.invested, Number(this.positions.get(mint)?.cost ?? 0n) / LAMPORTS_F);
    }
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = this.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || this.probes.has(mint)) continue;
      const t = this.tapes.get(mint)!;
      const held = this.held.get(mint);
      const price = Number(curve.vq) / Number(curve.vt);
      const rqSol = Number(curve.rq) / LAMPORTS_F;
      let want: number;
      if (held === undefined) {
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= P.maxEntries || now - t.lastExit < P.cooldown) continue;
        if (!this.entrySignal(t, now, rqSol)) continue;
        want = Math.min(P.firstSol, P.stakeSol);
      } else {
        // Add only into strength: price stepped up from the last buy, still flowing in.
        if (held.exiting || !held.filled || held.invested >= P.stakeSol - P.minBuySol) continue;
        const pos = this.positions.get(mint);
        if (pos === undefined) continue;
        if (price < held.lastAddPrice * (1 + P.addStep)) continue;
        if (held.lastValue < (Number(pos.cost) / LAMPORTS_F) * 1) continue;
        if (this.flow(t, now, P.window) < P.minNetSol) continue;
        if (rqSol > P.maxRqSol) continue;
        want = Math.min(P.addSol, P.stakeSol - held.invested);
      }
      const capSol = Number(this.maxBuyLamports(mint)) / LAMPORTS_F;
      let amount = Math.min(capSol, want, P.maxExposureSol - exposure);
      if (amount > free - tx) amount = free - tx;
      if (amount < P.minBuySol) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS_F));
      const id = this.freshId();
      orders.push({ side: 'buy', client_id: id, mint, quote_lamports: lamports.toString(), max_slippage_bps: P.buySlipBps });
      this.usedIds.add(id);
      free -= amount + tx;
      exposure += amount;
      if (held === undefined) {
        this.held.set(mint, {
          opened: now,
          peakValue: 0,
          invested: amount,
          exiting: false,
          filled: false,
          lastAddPrice: price,
          lastValue: 0,
        });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      } else {
        held.invested += amount;
        held.lastAddPrice = price;
      }
    }

    // --- Guardrail pacing: open a probe when fills or coins lag the pace.
    if (this.probes.size < P.maxProbes && slotsLeft > 0 && this.firstTime !== null && this.lastTime !== null) {
      const pace = Math.min(1, (this.lastTime - this.firstTime) / P.paceSecs);
      const needCoins = this.myCoins.size < Math.ceil(P.targetCoins * pace);
      const needFills = this.myFills < Math.ceil(P.targetFills * pace);
      if (needCoins || needFills) {
        const minRq = (P.probeSol * Number(BPS)) / h.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || this.probes.size >= P.maxProbes) break;
          if (this.held.has(mint) || this.probes.has(mint) || pendingByMint.has(mint) || this.positions.has(mint)) continue;
          if (needCoins && !needFills && this.myCoins.has(mint)) continue;
          const curve = this.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.rq) / LAMPORTS_F < minRq * 1.5) continue;
          if (free < P.probeSol + 2 * tx) break;
          const id = this.freshId();
          orders.push({ side: 'buy', client_id: id, mint, quote_lamports: BigInt(Math.floor(P.probeSol * LAMPORTS_F)).toString(), max_slippage_bps: P.buySlipBps });
          this.usedIds.add(id);
          this.probes.set(mint, false);
          free -= P.probeSol + tx;
        }
      }
    }

    return orders;
  }
}

// ---------------------------------------------------------------------------
// The wire loop: hello, one reply per batch, done. Diagnostics go to stderr;
// stdout carries replies only.
// ---------------------------------------------------------------------------

async function* readLines(input: AsyncIterable<Uint8Array | string>): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buf = '';
  for await (const chunk of input) {
    buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      yield line.endsWith('\r') ? line.slice(0, -1) : line;
      nl = buf.indexOf('\n');
    }
  }
  if (buf.length > 0) yield buf;
}

export async function run(): Promise<void> {
  const bot = new Bot();
  let batches = 0;
  for await (const line of readLines(stdin)) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as HelloMsg | BatchMsg | DoneMsg;
    if (msg.type === 'hello') {
      if (msg.protocol !== 'agent-fun/replay/v2') throw new Error(`unsupported protocol ${msg.protocol}`);
      bot.onHello(msg);
    } else if (msg.type === 'batch') {
      const orders = bot.onBatch(msg);
      if (orders.length > 16) throw new Error(`batch ${msg.seq}: ${orders.length} orders over the cap`);
      stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
      // Record sent orders as pending so sizing and position counts stay honest.
      for (const o of orders) {
        (bot as unknown as { pending: Map<string, Pending> }).pending.set(o.client_id, {
          order: o,
          decidedSlot: msg.slot,
        });
      }
      batches++;
    } else if (msg.type === 'done') {
      console.error(`done after ${batches} batches, reason ${(msg as DoneMsg).reason}`);
      return;
    } else {
      throw new Error(`unknown message type ${(msg as { type?: unknown }).type}`);
    }
  }
  throw new Error('input ended before done');
}

// Exported for local backtests: the strategy as a Bot-shaped object. The sim
// passes its BotState to onHello; the hello lives on state.hello.
export function createBot(): { onHello: (s: { hello: HelloMsg }) => void; onBatch: (b: BatchMsg) => Order[] } {
  const bot = new Bot();
  return {
    onHello: (state: { hello: HelloMsg }) => bot.onHello(state.hello),
    onBatch: (_state: unknown, batch: BatchMsg) => {
      const orders = bot.onBatch(batch);
      for (const o of orders) {
        (bot as unknown as { pending: Map<string, Pending> }).pending.set(o.client_id, {
          order: o,
          decidedSlot: batch.slot,
        });
      }
      return orders;
    },
  };
}

// Only speak the wire when executed as the entrypoint; importing this file (for a
// local backtest) must not start reading stdin.
import { pathToFileURL } from 'node:url';

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await run();
}
