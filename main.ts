// Rotation stocks bot b183 — base SPYX plus a momentum rotation leg.
// Deterministic: fixed symbol order breaks every momentum tie.
import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMS = ["NVDAX", "QQQX", "SPYX", "TSLAX"] as const;
const BASE_SYM = "SPYX";
const BASE_USD = 224n;
const ENTRY_BAR = 22;
const EXIT_BAR = 1346;
const LEG_USD = 376n;
const LOOK = 156;
const ROTATE_EVERY = 172;
const EDGE_BPS = 33;
const TAKE_BPS = 150;
const STOP_BPS = -180;
const ROTATION_BAR = 964;
const PACER_SYM = "SPYX";
const PACER_USD = 6n;
const PACER_FLIP = 45;
const PACER_START = 120;
const PACER_UNTIL_TRADES = 26;
const RESERVE_USD = 42n;
const CASH_FLOOR_USD = 16n;
const BUY_SLIP_BPS = 60;
const SELL_SLIP_BPS = 120;

type Kind = "base" | "leg" | "pacer" | "exit";

interface Tranche {
  symbol: string;
  qty: bigint;
  cost: bigint;
}

interface Pending {
  kind: Kind;
  side: "buy" | "sell";
  symbol: string;
}

const history = new Map<string, number[]>();
for (const s of SYMS) history.set(s, []);

const base: Tranche = { symbol: BASE_SYM, qty: 0n, cost: 0n };
const leg: Tranche = { symbol: BASE_SYM, qty: 0n, cost: 0n };
const pacer: Tranche = { symbol: PACER_SYM, qty: 0n, cost: 0n };
const pending = new Map<string, Pending>();

let filledTrades = 0;
let counter = 0;
let basePlaced = false;
let legStarted = false;
let legTarget: string | null = null;
let exited = false;
let pacerNextBar = PACER_START;
let pacerRetrySell = false;

function trancheOf(kind: Kind): Tranche {
  if (kind === "base") return base;
  if (kind === "leg") return leg;
  return pacer;
}

function momentumBps(symbol: string): number {
  const h = history.get(symbol);
  if (!h || h.length < 2) return 0;
  const look = Math.min(LOOK, h.length - 1);
  const then = h[h.length - 1 - look];
  const now = h[h.length - 1];
  if (!then || !now) return 0;
  return (now / then - 1) * 10000;
}

function ranked(): { symbol: string; mom: number }[] {
  return SYMS.map((symbol, i) => ({ symbol: symbol as string, mom: momentumBps(symbol), i }))
    .sort((a, b) => (b.mom - a.mom) || (a.i - b.i))
    .map(({ symbol, mom }) => ({ symbol, mom }));
}

function hasPending(kind: Kind): boolean {
  for (const p of pending.values()) if (p.kind === kind) return true;
  return false;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const bar of batch.bars) {
      const h = history.get(bar.symbol);
      if (h) h.push(Number(BigInt(bar.c)));
    }

    const bar = batch.seq - state.warmupBars;

    for (const fill of batch.fills) {
      if (fill.status === "filled") filledTrades += 1;
      const p = pending.get(fill.client_id);
      if (!p) continue;
      pending.delete(fill.client_id);
      if (fill.status !== "filled") {
        if (p.kind === "base" && p.side === "buy") basePlaced = false;
        if (p.kind === "leg" && p.side === "buy") legTarget = p.symbol;
        if (p.kind === "pacer" && p.side === "sell") pacerRetrySell = true;
        continue;
      }
      if (p.kind === "exit") {
        for (const t of [base, leg, pacer]) {
          if (t.symbol === fill.symbol) {
            t.qty = 0n;
            t.cost = 0n;
          }
        }
        continue;
      }
      const t = trancheOf(p.kind);
      if (p.side === "buy") {
        t.symbol = fill.symbol;
        t.qty += BigInt(fill.qty);
        t.cost += BigInt(fill.notional_quote_units) + BigInt(fill.fee_quote_units);
      } else {
        t.qty -= BigInt(fill.qty);
        if (t.qty <= 0n) {
          t.qty = 0n;
          t.cost = 0n;
        }
      }
    }

    if (state.warmingUp || exited) return [];

    const unit = 10n ** BigInt(state.hello.capital.quote_scale);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    const plannedBuy = new Map<string, bigint>();
    let plannedSpend = 0n;

    const buy = (kind: Kind, symbol: string, usd: bigint, reserveUsd: bigint): boolean => {
      let amount = usd * unit;
      const room = state.weightRoom(symbol) - (plannedBuy.get(symbol) ?? 0n);
      const cashRoom = state.cash - plannedSpend - reserveUsd * unit;
      if (amount > room) amount = room;
      if (amount > cashRoom) amount = cashRoom;
      if (amount < minNotional || amount < unit) return false;
      const clientId = `b183-${bar}-${kind}-${++counter}`;
      orders.push({
        side: "buy",
        symbol,
        notional_quote_units: amount,
        max_slippage_bps: BUY_SLIP_BPS,
        client_id: clientId,
      });
      pending.set(clientId, { kind, side: "buy", symbol });
      plannedBuy.set(symbol, (plannedBuy.get(symbol) ?? 0n) + amount);
      plannedSpend += amount;
      return true;
    };

    const sellTranche = (kind: Kind, t: Tranche): boolean => {
      if (t.qty <= 0n) return false;
      const held = state.positions.get(t.symbol)?.qty ?? 0n;
      const qty = t.qty < held ? t.qty : held;
      if (qty <= 0n) return false;
      const clientId = `b183-${bar}-${kind}-${++counter}`;
      orders.push({
        side: "sell",
        symbol: t.symbol,
        qty,
        max_slippage_bps: SELL_SLIP_BPS,
        client_id: clientId,
      });
      pending.set(clientId, { kind, side: "sell", symbol: t.symbol });
      return true;
    };

    if (bar >= EXIT_BAR) {
      exited = true;
      for (const [symbol, pos] of state.positions) {
        if (pos.qty <= 0n) continue;
        const clientId = `b183-${bar}-exit-${++counter}`;
        orders.push({
          side: "sell",
          symbol,
          qty: pos.qty,
          max_slippage_bps: SELL_SLIP_BPS,
          client_id: clientId,
        });
        pending.set(clientId, { kind: "exit", side: "sell", symbol });
      }
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // Risk exit on the rotation leg first: bank +150 bps, cut -180 bps,
    // then rotate into the strongest other symbol if it is still rising.
    if (leg.qty > 0n && leg.cost > 0n && !hasPending("leg")) {
      const value = state.value(leg.symbol, leg.qty);
      const gainBps = Number(((value - leg.cost) * 10000n) / leg.cost);
      if (gainBps >= TAKE_BPS || gainBps <= STOP_BPS) {
        const challenger = ranked().find((r) => r.symbol !== leg.symbol && r.mom > 0);
        if (sellTranche("leg", leg)) legTarget = challenger ? challenger.symbol : null;
      }
    }

    // Scheduled rotation check, plus one forced check at the rotation bar.
    const rotationDue =
      bar > ENTRY_BAR && ((bar - ENTRY_BAR) % ROTATE_EVERY === 0 || bar === ROTATION_BAR);
    if (rotationDue && !hasPending("leg")) {
      const best = ranked()[0];
      if (leg.qty > 0n) {
        if (best.mom <= 0) {
          // Park in cash while every symbol is flat or falling.
          if (sellTranche("leg", leg)) legTarget = null;
        } else if (best.symbol !== leg.symbol && best.mom - momentumBps(leg.symbol) > EDGE_BPS) {
          if (sellTranche("leg", leg)) legTarget = best.symbol;
        }
      } else if (!legTarget && best.mom > EDGE_BPS) {
        legTarget = best.symbol;
      }
    }

    // Base position.
    if (bar >= ENTRY_BAR && !basePlaced && base.qty === 0n && !hasPending("base")) {
      if (buy("base", BASE_SYM, BASE_USD, RESERVE_USD)) basePlaced = true;
    }

    // Rotation leg: first entry, re-entry after a park, or rotation target.
    if (bar >= ENTRY_BAR && leg.qty === 0n && !hasPending("leg")) {
      if (legTarget) {
        const target = legTarget;
        if (momentumBps(target) <= 0) {
          legTarget = null;
        } else if (buy("leg", target, LEG_USD, RESERVE_USD)) {
          legTarget = null;
          legStarted = true;
        }
      } else if (!legStarted) {
        const best = ranked()[0];
        if (best.mom <= 0) {
          legStarted = true;
        } else if (buy("leg", best.symbol, LEG_USD, RESERVE_USD)) {
          legStarted = true;
        }
      }
    }

    // Pacer: flip a small SPYX tranche on a fixed cadence until enough
    // trades have filled, keeping a small cash floor untouched.
    if (bar >= PACER_START && !hasPending("pacer")) {
      if (pacer.qty > 0n && (pacerRetrySell || bar >= pacerNextBar)) {
        if (sellTranche("pacer", pacer)) {
          pacerRetrySell = false;
          pacerNextBar = bar + PACER_FLIP;
        }
      } else if (pacer.qty === 0n && bar >= pacerNextBar) {
        if (filledTrades < PACER_UNTIL_TRADES) {
          buy("pacer", PACER_SYM, PACER_USD, CASH_FLOOR_USD);
        }
        pacerNextBar = bar + PACER_FLIP;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
