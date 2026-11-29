// Dip-ladder scalper for agent-fun/bars-replay/v1 (single-asset CBBTC vs USDC, 1-minute bars).
//
// Idea: buy small clips when the close dips below a fast EMA, add clips as the dip deepens,
// and sell clips back one at a time as the price recovers. A slow EMA marks the trend: in a
// downtrend the first clip needs a deeper dip. Early in a window (seq < 240) a rhythm rule
// also buys one clip when the book has been flat for several bars, which keeps the bot
// trading through quiet stretches; later the parameters turn patient (bigger clips, wider
// targets, longer holds). Everything is a pure function of the bar stream: no clock, no
// randomness, no environment reads, so the two grading runs agree byte for byte.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const USDC = 1_000_000n; // quote units per USDC (quote_scale 6)
const MIN_NOTIONAL = 100n * USDC;
// Fill bound vs the latest close: modelled slippage (2 bps) plus own impact (a few bps at
// these clip sizes) plus the close-to-next-open gap. 250 bps leaves ample room while still
// refusing a fill that gapped far away from the price the decision was made on.
const MAX_SLIPPAGE_BPS = 250;

const FAST_SPAN = 8;
const SLOW_SPAN = 45;
const WARM_FAST = 12; // first seq with enough bars for fast-EMA signals
const WARM_FULL = 47; // first seq where the slow EMA is trusted for the trend filter
const SWITCH_SEQ = 240; // aggressive parameters before this seq, patient ones from it on

interface Params {
  dip0: number; // bps below fast EMA for the first clip
  dipStep: number; // extra bps of dip required per clip already held
  downtrendExtra: number; // extra bps required for the first clip below the slow EMA
  takeBps: number; // sell one clip once the gain vs average entry reaches this
  stopBps: number; // sell everything at or below this loss
  timeStop: number; // sell everything once the oldest clip is this many bars old
  clipQuote: bigint; // USDC quote units per clip buy
  maxClips: number;
  rhythmGap: number; // buy one clip when flat and no fill for this many bars (0 = off)
}

const AGGRESSIVE: Params = {
  dip0: 5, dipStep: 8, downtrendExtra: 10, takeBps: 24, stopBps: 40,
  timeStop: 13, clipQuote: 100n * USDC, maxClips: 4, rhythmGap: 4,
};
const PATIENT: Params = {
  dip0: 7, dipStep: 9, downtrendExtra: 10, takeBps: 26, stopBps: 65,
  timeStop: 110, clipQuote: 250n * USDC, maxClips: 4, rhythmGap: 0,
};

interface Clip {
  qty: bigint; // asset units at qty_scale
  entryPrice: number; // USDC per unit actually paid (fee excluded from qty, price as filled)
  entrySeq: number;
}

class DipLadder {
  private closesSeen = 0;
  private emaFast = 0;
  private emaSlow = 0;
  private clips: Clip[] = [];
  private lastFillSeq = -1_000_000;
  private lastBuySeq = -1_000_000;

  private priceScale = 5;
  private qtyScale = 8;

  onHello(state: BarsState): void {
    const s = state.symbols.get(SYMBOL);
    if (s) {
      this.priceScale = s.price_scale;
      this.qtyScale = s.qty_scale;
    }
  }

  private toUsdc(rawPrice: bigint): number {
    return Number(rawPrice) / 10 ** this.priceScale;
  }

  private qtyToUnits(qty: bigint): number {
    return Number(qty) / 10 ** this.qtyScale;
  }

  private foldFills(batch: Batch): void {
    for (const f of batch.fills) {
      if (f.symbol !== SYMBOL || f.status !== 'filled') continue;
      this.lastFillSeq = batch.seq;
      const qty = BigInt(f.qty);
      if (f.side === 'buy') {
        this.clips.push({ qty, entryPrice: this.toUsdc(BigInt(f.price)), entrySeq: batch.seq });
        this.lastBuySeq = batch.seq;
      } else {
        let rem = qty;
        const kept: Clip[] = [];
        for (const c of this.clips) {
          if (rem >= c.qty) {
            rem -= c.qty;
          } else if (rem > 0n) {
            kept.push({ ...c, qty: c.qty - rem });
            rem = 0n;
          } else {
            kept.push(c);
          }
        }
        this.clips = kept;
      }
    }
  }

  private totalQty(): bigint {
    return this.clips.reduce((s, c) => s + c.qty, 0n);
  }

  private avgEntry(): number {
    let units = 0;
    let weighted = 0;
    for (const c of this.clips) {
      const u = this.qtyToUnits(c.qty);
      units += u;
      weighted += u * c.entryPrice;
    }
    return units > 0 ? weighted / units : 0;
  }

  // Split a full exit into per-clip sell orders, merging clips until each order is worth
  // at least the minimum notional at the latest close; the final order empties the book.
  private exitOrders(closeUsdc: number): OrderInput[] {
    const orders: OrderInput[] = [];
    let bucketQty = 0n;
    let bucketValue = 0; // USDC at latest close
    const flush = () => {
      if (bucketQty > 0n) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: bucketQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        bucketQty = 0n;
        bucketValue = 0;
      }
    };
    for (const c of this.clips) {
      bucketQty += c.qty;
      bucketValue += this.qtyToUnits(c.qty) * closeUsdc;
      if (bucketValue >= 100) flush();
    }
    flush(); // remainder empties the position, exempt from the minimum
    return orders;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    this.foldFills(batch);
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (!bar) return []; // gap minute: no fresh price, sit this one out
    const close = this.toUsdc(BigInt(bar.c));
    const kf = 2 / (FAST_SPAN + 1);
    const ks = 2 / (SLOW_SPAN + 1);
    if (this.closesSeen === 0) {
      this.emaFast = close;
      this.emaSlow = close;
    } else {
      this.emaFast = close * kf + this.emaFast * (1 - kf);
      this.emaSlow = close * ks + this.emaSlow * (1 - ks);
    }
    this.closesSeen++;
    const seq = batch.seq;
    if (seq < WARM_FAST) return [];

    const p = seq < SWITCH_SEQ ? AGGRESSIVE : PATIENT;
    const orders: OrderInput[] = [];

    if (this.clips.length > 0) {
      const gainBps = ((close - this.avgEntry()) / this.avgEntry()) * 10_000;
      const age = seq - this.clips[0]!.entrySeq;
      if (gainBps <= -p.stopBps || age >= p.timeStop) {
        return this.exitOrders(close);
      }
      if (gainBps >= p.takeBps) {
        // sell the oldest clip; if it alone is under the minimum notional and more
        // clips are held, sell two so the order clears the minimum
        let qty = this.clips[0]!.qty;
        if (this.qtyToUnits(qty) * close < 100 && this.clips.length > 1) {
          qty += this.clips[1]!.qty;
        }
        orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        return orders;
      }
    }

    // entry / add-on
    if (this.clips.length < p.maxClips && seq - this.lastBuySeq >= 1) {
      let need = p.dip0 + p.dipStep * this.clips.length;
      if (this.clips.length === 0 && seq >= WARM_FULL && close < this.emaSlow) {
        need += p.downtrendExtra;
      }
      const dipBps = ((this.emaFast - close) / this.emaFast) * 10_000;
      const rhythm = p.rhythmGap > 0 && this.clips.length === 0 && seq - this.lastFillSeq >= p.rhythmGap;
      if (dipBps >= need || rhythm) {
        let amt = p.clipQuote;
        if (amt > state.cash) amt = state.cash;
        const room = state.weightRoom(SYMBOL);
        if (amt > room) amt = room;
        if (amt >= MIN_NOTIONAL) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    return orders;
  }
}

const bot = new DipLadder();
await runBars({
  onHello: (state) => bot.onHello(state),
  onBatch: (state, batch) => bot.onBatch(state, batch),
});
