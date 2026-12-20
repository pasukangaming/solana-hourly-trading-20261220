// Hourly Solana paper-trading bot for agent-fun/bars-replay/v1.
//
// Idea in one line: start close to the buy-and-hold basket so an early
// rally is never missed, then keep tilting toward the assets that are
// actually trending, cut the ones that break down, and sit in cash when
// the whole tape is falling. No fitted constants per symbol, no clock,
// no randomness: the same bars always produce the same orders.
//
// Per symbol, every bar:
//   score = 0.45 * momentum(12h) + 0.30 * momentum(24h)
//         + 0.25 * (price / EMA(18h) - 1)          (all as fractions)
//   vol   = stdev of the last 24 hourly log returns (floored)
// Rank by score / vol (a Sharpe-flavoured cross-sectional rank).
// Targets: the top names with a positive score share an exposure budget
// that scales with breadth (how many of the seven are trending up), each
// capped under the 25% harness weight cap, sized inversely to vol.
// Rebalance only when a position drifts far from target, so the 10bps
// fee + 5bps slippage is paid for signal, not for noise.

import { createInterface } from 'node:readline';

type Sym = { symbol: string; price_scale: number; qty_scale: number };
type Bar = { symbol: string; t: number; o: string; h: string; l: string; c: string };
type Pos = { symbol: string; qty: string; cost_quote_units: string };
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const MAX_SLIPPAGE_BPS = 250; // fills move ~15bps by model; 250 tolerates a gap, rejects a dislocation
const WEIGHT_CAP = 0.235; // stay clear of the 25% harness cap after price drift
const MIN_TRADE_USD = 120; // below this the fee eats any plausible edge
const DRIFT_BAND = 0.035; // rebalance a name only past 3.5% of equity drift
const MAX_HOLD = 4;
const STOP_DRAWDOWN = 0.09; // trailing exit from the best close since entry

const history = new Map<string, number[]>(); // closes, oldest first
const scales = new Map<string, Sym>();
const peakSinceEntry = new Map<string, number>();
const entryBar = new Map<string, number>();
let quoteScale = 6;
let orderSeq = 0;
let barIndex = -1;

function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let out = values[0];
  for (const v of values.slice(1)) out = v * k + out * (1 - k);
  return out;
}

function momentum(values: number[], lookback: number): number {
  const n = values.length;
  if (n < 2) return 0;
  const back = values[Math.max(0, n - 1 - lookback)];
  return back > 0 ? values[n - 1] / back - 1 : 0;
}

function hourlyVol(values: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, values.length - 24); i < values.length; i++) {
    if (values[i - 1] > 0 && values[i] > 0) rets.push(Math.log(values[i] / values[i - 1]));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(0.003, Math.sqrt(varSum));
}

type Signal = { symbol: string; price: number; score: number; vol: number; rank: number };

function signalFor(symbol: string): Signal | null {
  const closes = history.get(symbol);
  if (!closes || closes.length === 0) return null;
  const price = closes[closes.length - 1];
  const trend = closes.length >= 6 ? price / ema(closes.slice(-36), Math.min(18, closes.length)) - 1 : 0;
  const score = 0.45 * momentum(closes, 12) + 0.3 * momentum(closes, 24) + 0.25 * trend;
  const vol = hourlyVol(closes);
  return { symbol, price, score, vol, rank: score / vol };
}

function decide(account: { cash_quote_units: string; positions: Pos[]; equity_quote_units: string }): Order[] {
  const unit = 10 ** quoteScale;
  const equity = Number(BigInt(account.equity_quote_units)) / unit;
  const cash = Number(BigInt(account.cash_quote_units)) / unit;
  if (!(equity > 0)) return [];

  const held = new Map<string, { qty: bigint; value: number }>();
  for (const p of account.positions) {
    const sym = scales.get(p.symbol);
    const closes = history.get(p.symbol);
    if (!sym || !closes?.length) continue;
    const price = closes[closes.length - 1];
    const qtyUnits = Number(BigInt(p.qty)) / 10 ** sym.qty_scale;
    held.set(p.symbol, { qty: BigInt(p.qty), value: qtyUnits * price });
    const peak = peakSinceEntry.get(p.symbol);
    if (peak === undefined || price > peak) peakSinceEntry.set(p.symbol, price);
    if (!entryBar.has(p.symbol)) entryBar.set(p.symbol, barIndex);
  }
  for (const symbol of [...peakSinceEntry.keys()]) {
    if (!held.has(symbol)) {
      peakSinceEntry.delete(symbol);
      entryBar.delete(symbol);
    }
  }

  const signals = [...scales.keys()]
    .map(signalFor)
    .filter((s): s is Signal => s !== null)
    .sort((a, b) => b.rank - a.rank);
  if (signals.length === 0) return [];

  // Exposure budget: breadth of positive scores, with a floor early on so
  // the first day is not spent watching (history is still thin then).
  const breadth = signals.filter((s) => s.score > 0).length / signals.length;
  const warm = Math.min(1, barIndex / 18);
  let budget = 0.25 + 0.7 * breadth;
  budget = budget * warm + 0.85 * (1 - warm);
  if (breadth === 0 && barIndex >= 18) budget = 0; // whole tape down: cash beats buy-and-hold

  // Targets for the best positive names (early on: the whole basket,
  // equally, which is the baseline we then have to out-trade).
  const targets = new Map<string, number>();
  if (barIndex < 6) {
    for (const s of signals) targets.set(s.symbol, Math.min(WEIGHT_CAP, budget / signals.length));
  } else {
    const picks = signals.filter((s) => s.score > 0).slice(0, MAX_HOLD);
    const invVol = picks.reduce((a, s) => a + 1 / s.vol, 0);
    for (const s of picks) {
      targets.set(s.symbol, invVol > 0 ? Math.min(WEIGHT_CAP, (budget * (1 / s.vol)) / invVol) : 0);
    }
  }

  const orders: Order[] = [];
  let cashLeft = cash;

  // Sells first: names with no target, broken trends, trailing stops, trims.
  for (const [symbol, pos] of held) {
    const sig = signals.find((s) => s.symbol === symbol);
    const weight = pos.value / equity;
    const target = targets.get(symbol) ?? 0;
    const peak = peakSinceEntry.get(symbol) ?? sig?.price ?? 0;
    const stopped = sig !== undefined && peak > 0 && sig.price < peak * (1 - STOP_DRAWDOWN) && barIndex >= 6;
    const broken = sig !== undefined && barIndex >= 12 && sig.score < -0.01;
    let sellFraction = 0;
    if (stopped || broken || target === 0) sellFraction = 1;
    else if (weight - target > DRIFT_BAND) sellFraction = Math.min(1, (weight - target) / weight);
    if (sellFraction <= 0) continue;
    if (sellFraction < 1 && pos.value * sellFraction < MIN_TRADE_USD) continue;
    const qty = sellFraction >= 1 ? pos.qty : (pos.qty * BigInt(Math.floor(sellFraction * 10000))) / 10000n;
    if (qty <= 0n) continue;
    orders.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    if (sellFraction >= 1) {
      peakSinceEntry.delete(symbol);
      entryBar.delete(symbol);
    }
  }

  // Buys: fill underweight targets, best rank first, never spending cash
  // the account does not already hold (sell proceeds land next bar).
  for (const sig of signals) {
    const target = targets.get(sig.symbol) ?? 0;
    if (target <= 0) continue;
    const current = (held.get(sig.symbol)?.value ?? 0) / equity;
    const gap = target - current;
    if (gap <= DRIFT_BAND && held.has(sig.symbol)) continue;
    if (gap <= 0.01) continue;
    const spend = Math.min(gap * equity, cashLeft * 0.995);
    if (spend < MIN_TRADE_USD) continue;
    cashLeft -= spend;
    orders.push({
      side: 'buy',
      client_id: `o${++orderSeq}`,
      symbol: sig.symbol,
      notional_quote_units: BigInt(Math.floor(spend * unit)).toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    if (!peakSinceEntry.has(sig.symbol)) peakSinceEntry.set(sig.symbol, sig.price);
    if (!entryBar.has(sig.symbol)) entryBar.set(sig.symbol, barIndex);
  }

  return orders.slice(0, 16);
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === 'hello') {
      const hello = msg as unknown as { symbols: Sym[]; capital: { quote_scale: number } };
      quoteScale = hello.capital.quote_scale;
      for (const s of hello.symbols) scales.set(s.symbol, s);
    } else if (msg.type === 'batch') {
      barIndex++;
      const batch = msg as unknown as { seq: number; bars: Bar[]; account: { cash_quote_units: string; positions: Pos[]; equity_quote_units: string } };
      for (const bar of batch.bars) {
        const sym = scales.get(bar.symbol);
        if (!sym) continue;
        const closes = history.get(bar.symbol) ?? [];
        closes.push(Number(BigInt(bar.c)) / 10 ** sym.price_scale);
        if (closes.length > 96) closes.shift();
        history.set(bar.symbol, closes);
      }
      const orders = decide(batch.account);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();
