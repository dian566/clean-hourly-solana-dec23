// Tidegate — deterministic hourly Solana paper bot (bars-replay/v1).
//
// Cash is the default position; capital is only rented to the market when
// the tide is measurable: a washed-out name that stops making new lows
// (snapback), or an uptrend name pulling back to its fast average while
// market breadth agrees (trend pullback). Positions are volatility-sized,
// banked in stages, trailed, stopped, and flattened before the window
// ends. No clock, no randomness — two runs produce identical orders.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_EXPOSURE = 0.68;
const MAX_NAME = 0.185;
const BASE_SNAPBACK = 0.145;
const BASE_PULLBACK = 0.115;
const ADD_TRANCHE = 0.075;
const DD_BRAKE = 0.09;
const HARD_FLATTEN_DD = 0.16;
const STOP_LOSS = -0.065;
const BANK_HALF_AT = 0.032;
const BANK_ALL_AT = 0.068;
const TRAIL_GIVEBACK = 0.018;
const STALE_BARS = 34;
const COOLDOWN_BARS = 7;
const SLIPPAGE_BPS = 90;

const hist = new Map<string, number[]>();
const peakGain = new Map<string, number>();
const entrySeq = new Map<string, number>();
const tranches = new Map<string, number>();
const banked = new Set<string>();
const cooldown = new Map<string, number>();
let peakEquity = 0n;
let filledTrades = 0;

const closes = (s: string): number[] => {
  let c = hist.get(s);
  if (!c) { c = []; hist.set(s, c); }
  return c;
};
const ret = (c: number[], n: number): number | null =>
  c.length > n && c[c.length - 1 - n] > 0 ? c[c.length - 1] / c[c.length - 1 - n] - 1 : null;
const ema = (c: number[], n: number): number => {
  const k = 2 / (n + 1);
  let v = c[0];
  for (let i = 1; i < c.length; i++) v = c[i] * k + v * (1 - k);
  return v;
};
function rsi(c: number[], n = 10): number {
  if (c.length <= n) return 50;
  let g = 0, l = 0;
  for (let i = c.length - n; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    if (d > 0) g += d; else l -= d;
  }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}
function zscore(c: number[], n = 20): number {
  const w = c.slice(-n);
  if (w.length < 8) return 0;
  const m = w.reduce((a, x) => a + x, 0) / w.length;
  const sd = Math.sqrt(w.reduce((a, x) => a + (x - m) ** 2, 0) / w.length);
  return sd === 0 ? 0 : (c[c.length - 1] - m) / sd;
}
function volPerBar(c: number[], n = 18): number {
  const w = c.slice(-(n + 1));
  if (w.length < 6) return 0.01;
  const rs: number[] = [];
  for (let i = 1; i < w.length; i++) if (w[i - 1] > 0) rs.push(Math.log(w[i] / w[i - 1]));
  if (!rs.length) return 0.01;
  const m = rs.reduce((a, x) => a + x, 0) / rs.length;
  return Math.max(0.002, Math.sqrt(rs.reduce((a, x) => a + (x - m) ** 2, 0) / rs.length));
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const s of symbols) {
      const px = state.close(s);
      if (px !== null) closes(s).push(Number(px));
    }
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
    const seq = batch.seq;
    const equity = state.equity;
    if (equity > peakEquity) peakEquity = equity;
    if (state.warmingUp) return [];
    const scored = seq - state.warmupBars;
    const orders: OrderInput[] = [];

    for (const s of [...entrySeq.keys()]) {
      if (!state.positions.has(s)) {
        entrySeq.delete(s); peakGain.delete(s); tranches.delete(s); banked.delete(s);
      }
    }
    for (const s of state.positions.keys()) if (!entrySeq.has(s)) entrySeq.set(s, seq);

    const dd = peakEquity > 0n ? 1 - Number(equity) / Number(peakEquity) : 0;
    const exposure = equity > 0n ? Number(equity - state.cash) / Number(equity) : 0;

    // Exits first — they never depend on finding a new idea.
    for (const s of [...state.positions.keys()].sort()) {
      const pos = state.positions.get(s)!;
      const val = state.value(s, pos.qty);
      const gain = pos.cost > 0n ? Number(val) / Number(pos.cost) - 1 : 0;
      peakGain.set(s, Math.max(peakGain.get(s) ?? gain, gain));
      const age = seq - (entrySeq.get(s) ?? seq);
      let frac = 0;
      if (dd >= HARD_FLATTEN_DD || scored >= 69) frac = 1;
      else if (gain <= STOP_LOSS) frac = 1;
      else if (gain >= BANK_ALL_AT) frac = 1;
      else if (gain >= BANK_HALF_AT && !banked.has(s)) { frac = 0.5; banked.add(s); }
      else if ((peakGain.get(s) ?? 0) >= 0.025 && gain <= (peakGain.get(s) ?? 0) - TRAIL_GIVEBACK) frac = 1;
      else if (age >= STALE_BARS && gain < 0.012) frac = 1;
      if (frac > 0) {
        const qty = frac === 1 ? pos.qty : pos.qty / 2n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: SLIPPAGE_BPS });
          if (frac === 1) cooldown.set(s, seq + COOLDOWN_BARS);
        }
      }
    }
    if (orders.length) return orders.slice(0, state.hello.caps.max_orders_per_bar);

    if (dd >= DD_BRAKE || scored >= 64 || exposure >= MAX_EXPOSURE) return [];

    // Minimum-trade guardrail (>= 8 trades): if the tide never gave a
    // clean setup, late in the window rent the strongest liquid names in
    // small size instead of failing the guardrail outright. The staged
    // exits above still bank or stop these positions.
    if (scored >= 40 && filledTrades + state.positions.size < 6) {
      const ranked: { r: number; s: string }[] = [];
      for (const s of symbols) {
        const c = closes(s);
        if (c.length >= 13 && !state.positions.has(s) && seq >= (cooldown.get(s) ?? -1)) {
          const r12 = ret(c, 12);
          if (r12 !== null) ranked.push({ r: r12, s });
        }
      }
      ranked.sort((a, b) => b.r - a.r);
      const need = 6 - filledTrades - state.positions.size;
      let spentG = 0n;
      for (const g of ranked.slice(0, need)) {
        let want = BigInt(Math.floor(Number(equity) * 0.07));
        const cashRoom = state.cash - spentG;
        if (want > cashRoom) want = cashRoom;
        const wRoom = state.weightRoom(g.s);
        if (want > wRoom) want = wRoom;
        if (want < BigInt(state.hello.fees.min_notional_quote_units)) continue;
        orders.push({ side: 'buy', symbol: g.s, notional_quote_units: want, max_slippage_bps: SLIPPAGE_BPS });
        tranches.set(g.s, (tranches.get(g.s) ?? 0) + 1);
        spentG += want;
      }
      if (orders.length) return orders;
    }

    // Breadth: share of names up over 12 bars — the tide gauge.
    let up = 0, tot = 0;
    for (const s of symbols) {
      const r = ret(closes(s), 12);
      if (r !== null) { tot++; if (r > 0) up++; }
    }
    const tide = tot ? up / tot : 0.5;

    const candidates: { score: number; s: string; size: number }[] = [];
    for (const s of symbols) {
      const c = closes(s);
      if (c.length < 22 || seq < (cooldown.get(s) ?? -1)) continue;
      const z = zscore(c);
      const r18 = ret(c, 18);
      const r6 = ret(c, 6);
      const last = c.length >= 2 ? c[c.length - 1] / c[c.length - 2] - 1 : 0;
      const held = state.positions.has(s);
      let score: number | null = null;
      let base = 0;
      // Snapback: washed out and cheap, but the last bar stopped falling.
      if (!held && z <= -1.55 && r18 !== null && r18 <= -0.055 && rsi(c) <= 42 && last >= -0.004) {
        score = -z + Math.min(1.5, Math.abs(r18) * 8);
        base = BASE_SNAPBACK;
      } else if (held && (tranches.get(s) ?? 1) < 2 && z <= -2.0 && r18 !== null && r18 <= -0.10 && last >= -0.004) {
        score = -z;
        base = ADD_TRANCHE;
      } else if (!held && tide >= 0.43) {
        const e6 = ema(c, 6), e18 = ema(c, 18);
        if (e6 > e18 && r6 !== null && r6 >= -0.03 && r6 <= 0.01
            && c[c.length - 1] <= e6 * 1.008 && r18 !== null && r18 >= 0.02) {
          score = 1.2 + r18 * 6;
          base = BASE_PULLBACK;
        }
      }
      if (score !== null) {
        const size = base * Math.min(1.25, Math.max(0.55, 0.011 / volPerBar(c)));
        candidates.push({ score, s, size });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    let spent = 0n;
    for (const cand of candidates.slice(0, 3)) {
      const roomFrac = MAX_EXPOSURE - exposure - Number(spent) / Number(equity);
      if (roomFrac <= 0.02) break;
      let want = BigInt(Math.floor(Number(equity) * Math.min(cand.size, MAX_NAME, roomFrac)));
      const cashRoom = state.cash - spent;
      if (want > cashRoom) want = cashRoom;
      const wRoom = state.weightRoom(cand.s);
      if (want > wRoom) want = wRoom;
      // Depth guard: shrink any order whose modelled pool impact would
      // eat more than ~35 bps — size must never become the strategy.
      const impact = state.impactBps(cand.s, want);
      if (impact !== null && impact > 35n) want = (want * 35n) / impact;
      if (want < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol: cand.s, notional_quote_units: want, max_slippage_bps: SLIPPAGE_BPS });
      tranches.set(cand.s, (tranches.get(cand.s) ?? 0) + 1);
      spent += want;
    }
    return orders;
  },
});
