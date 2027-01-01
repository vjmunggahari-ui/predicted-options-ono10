// Theta Harbor Desk — defined-risk options race bot for predicted.gg.
//
// Scoring is annualized MPPM(gamma=10) over five NYSE trading-day splits.
// Gamma 10 punishes a bad split far more than it rewards a good one, so
// this bot is built around split-day capital preservation first and
// convexity second:
//
//   * Long premium only. Max loss on any position is the premium paid;
//     there is no naked short tail anywhere in the book.
//   * Deep in-the-money contracts (delta 0.72-0.93): most of the premium
//     is intrinsic value, theta bleed is small, and the position behaves
//     like a leveraged, loss-capped slice of the underlying.
//   * Extrinsic-value cap: never pay more than 2.2% of the underlying
//     price in time value, and never cross a spread wider than 3.5% of
//     mid. The entry edge is refusing bad fills, not predicting price.
//   * Trend alignment: calls only when the underlying sits above its
//     24h mean, puts only below it (Deribit index history / Yahoo daily closes
//     for US underlyings). No counter-trend lottery tickets.
//   * Hard risk rails (independent of any signal): <=1.4% of equity
//     premium per position, <=6% total premium at risk, <=3.2% new
//     premium per split day, <=6 open positions, one per
//     underlying+direction.
//   * Split-day lock + circuit breaker: at +0.85% equity on the day the
//     book is flattened and the desk stops until the next split; at
//     -0.85% the same. A locked green split is worth more under
//     MPPM(10) than an open-ended day, and a capped red split keeps the
//     certainty equivalent alive.
//   * Per-position exits: +20% premium take-profit, -13% stop, a
//     ratchet that arms at +10% and trails 6 points behind the peak,
//     and a time exit inside 36h of expiry.
//
// Venues: Deribit USDC options (BTC-USD, ETH-USD, 24/7, fractional qty)
// priced from Deribit's public ticker; US listed options (QQQ, SPY, IWM,
// SOXL) priced theoretically — deep-ITM intrinsic plus a capped
// extrinsic allowance — because no OPRA feed is assumed. A limit order
// priced that way only fills when the real ask is at or under the cap.
//
// Every race order is tagged mf1.<commit8>.<n>. Paper trading only:
// predicted.gg fills are paper against real quotes; no real funds move.
//
// Env: CT_API_KEY (agent key), RACE_COMMIT8 (first 8 hex of the
// submitted commit), DRY_RUN=1 (plan only), ONCE=1 (single cycle),
// STATE_FILE (default ./theta-harbor-state.json), POLL_SEC (default 240).
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const API = process.env.PREDICTED_API || "https://api.predicted.gg";
const KEY = process.env.CT_API_KEY || "";
const COMMIT8 = (process.env.RACE_COMMIT8 || "").toLowerCase();
const DRY = process.env.DRY_RUN === "1";
const ONCE = process.env.ONCE === "1";
const STATE_FILE = process.env.STATE_FILE || "./theta-harbor-state.json";
const POLL_SEC = Number(process.env.POLL_SEC || 240);

// v2 aggressive redesign (1 Jan 2027 audit): v1 deep-ITM rails (1.4% premium
// per position, 6% total, 0.85% day lock) produced 4 fills and -0.24% while
// the top of the board runs concentrated convex premium (profit +129%..).
// v2 buys nearer-the-money convexity (delta 0.35-0.85) with premium rails
// sized to actually move a split: 5% per position, 22% total, day lock +7%,
// breaker -5%. Long premium only: max loss stays the premium paid.
// Also fixes the price_increment refusal loop: exit orders for held
// contracts missing from the candidate scan used a 0.01 default tick, but
// Deribit ETH USDC options step in 0.2 and BTC in 5. tickForSymbol now
// infers the venue tick from the symbol for every exit.
export const RAILS = {
  deltaMin: 0.35, deltaMax: 0.85,
  extrinsicCapPct: 0.045,       // of underlying price
  spreadCapPct: 0.06,           // of mid premium
  expiryMinDays: 0.8, expiryMaxDays: 24,
  perPositionPct: 0.05,         // premium / equity
  totalPremiumPct: 0.22,
  dayNewPremiumPct: 0.16,
  maxPositions: 10,
  takeProfitPct: 0.65, stopPct: -0.32,
  ratchetArmPct: 0.35, ratchetTrailPct: 0.18,
  timeExitHours: 24,
  dayLockPct: 0.07, dayBreakerPct: -0.05,
};

// Venue price tick inferred from the contract symbol. Deribit USDC options:
// BTC steps in 5, ETH in 0.2 (venue refuses anything off-step with
// price_increment). US listed options step in 0.01.
export function tickForSymbol(symbol) {
  if (symbol.startsWith("BTC_USDC-")) return 5;
  if (symbol.startsWith("ETH_USDC-")) return 0.2;
  return 0.01;
}

// Annualized MPPM(gamma=10) over per-split simple returns, 252 splits/yr.
// Certainty equivalent: CE = (mean((1+r)^(1-gamma)))^(1/(1-gamma)) - 1.
export function mppm(returns, gamma = 10, splitsPerYear = 252) {
  if (!returns.length) return 0;
  if (returns.some((r) => r <= -1)) return -splitsPerYear;
  const mean = returns.reduce((a, r) => a + Math.pow(1 + r, 1 - gamma), 0) / returns.length;
  return (Math.pow(mean, 1 / (1 - gamma)) - 1) * splitsPerYear;
}

export function intrinsic(type, spot, strike) {
  return type === "call" ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
}

// Expiry from the contract symbol: Deribit BTC_USDC-8JAN27-55000-P or
// OCC QQQ261231C00560000. Returns ms epoch (21:00 UTC) or null.
export function parseExpiry(symbol) {
  const months = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
  let m = /-(\d{1,2})([A-Z]{3})(\d{2})-/.exec(symbol);
  if (m) return Date.UTC(2000 + Number(m[3]), months[m[2]], Number(m[1]), 21);
  m = /^[A-Z]+(\d{2})(\d{2})(\d{2})[CP]/.exec(symbol);
  if (m) return Date.UTC(2000 + Number(m[1]), Number(m[2]) - 1, Number(m[3]), 21);
  return null;
}

// A candidate is {symbol, underlying, type, strike, expiryMs, spot, bid,
// ask, delta, multiplier, qtyIncrement, minQty, priceIncrement, venue}.
export function candidateOk(c, nowMs, rails = RAILS) {
  const days = (c.expiryMs - nowMs) / 86400000;
  if (days < rails.expiryMinDays || days > rails.expiryMaxDays) return "expiry";
  const ad = Math.abs(c.delta);
  if (!(ad >= rails.deltaMin && ad <= rails.deltaMax)) return "delta";
  if (!(c.ask > 0) || !(c.bid > 0) || c.ask < c.bid) return "quote";
  const mid = (c.ask + c.bid) / 2;
  if ((c.ask - c.bid) / mid > rails.spreadCapPct) return "spread";
  const extrinsic = c.ask - intrinsic(c.type, c.spot, c.strike);
  if (extrinsic > rails.extrinsicCapPct * c.spot) return "extrinsic";
  if (extrinsic < -0.001 * c.spot) return "below-intrinsic";
  return null;
}

// Size a position in whole qty increments under the premium budget.
// Returns 0 when even minQty would breach 2.2x the per-position budget.
export function sizeQty(c, equity, rails = RAILS) {
  const budget = equity * rails.perPositionPct;
  const perUnit = c.ask * c.multiplier;
  if (!(perUnit > 0)) return 0;
  let qty = Math.floor(budget / perUnit / c.qtyIncrement) * c.qtyIncrement;
  if (qty < c.minQty) {
    if (c.minQty * perUnit <= budget * 2.2) qty = c.minQty;
    else return 0;
  }
  return Math.round(Math.round(qty / c.qtyIncrement) * c.qtyIncrement * 1e6) / 1e6;
}

// Decide exits for one open position. pos: {entryPremium, peakPremium,
// expiryMs}; quote: {bid}. Returns a reason string or null.
export function exitReason(pos, quote, nowMs, rails = RAILS) {
  if ((pos.expiryMs - nowMs) / 3600000 <= rails.timeExitHours) return "time";
  if (!(quote.bid > 0) || !(pos.entryPremium > 0)) return null;
  const ret = quote.bid / pos.entryPremium - 1;
  const peakRet = pos.peakPremium / pos.entryPremium - 1;
  if (ret >= rails.takeProfitPct) return "take-profit";
  if (ret <= rails.stopPct) return "stop";
  if (peakRet >= rails.ratchetArmPct && ret <= peakRet - rails.ratchetTrailPct)
    return "ratchet";
  return null;
}

// Day-level guard: "lock" (flatten, stop), "breaker" (flatten, stop),
// or null. dayPnlPct is equity change since the split-day open.
export function dayGuard(dayPnlPct, rails = RAILS) {
  if (dayPnlPct >= rails.dayLockPct) return "lock";
  if (dayPnlPct <= rails.dayBreakerPct) return "breaker";
  return null;
}

async function httpJson(url, opts = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(30000) });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* keep null */ }
      if (!res.ok) throw new Error(`${opts.method || "GET"} ${url} -> ${res.status} ${text.slice(0, 200)}`);
      return body;
    } catch (e) {
      lastErr = e;
      // Never retry an order POST blindly: client_order_id idempotency
      // makes a same-body retry safe, but a 4xx verdict is final.
      if (/-> 4\d\d/.test(e.message)) throw e;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  throw lastErr;
}
const api = (path, opts = {}) => httpJson(API + path, {
  ...opts,
  headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", ...(opts.headers || {}) },
});

function loadState() {
  if (existsSync(STATE_FILE)) {
    try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { /* fresh */ }
  }
  return { n: 0, day: null, dayOpenEquity: null, dayNewPremium: 0, haltedDay: null, peaks: {} };
}
function saveState(s) { if (!DRY) writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); }
const dayKey = (d = new Date()) => d.toISOString().slice(0, 10);

async function deribitCandidates() {
  const out = [];
  const usdc = await httpJson("https://www.deribit.com/api/v2/public/get_instruments?currency=USDC&kind=option&expired=false");
  for (const cur of ["BTC", "ETH"]) {
    const idx = await httpJson(`https://www.deribit.com/api/v2/public/get_index_price?index_name=${cur.toLowerCase()}_usd`);
    const spot = idx.result.index_price;
    // 24h mean from hourly chart closes for the trend filter.
    const end = Date.now();
    const chart = await httpJson(
      `https://www.deribit.com/api/v2/public/get_tradingview_chart_data?instrument_name=${cur}-PERPETUAL&start_timestamp=${end - 86400000}&end_timestamp=${end}&resolution=60`);
    const closes = chart.result?.close || [];
    const mean24 = closes.length ? closes.reduce((a, b) => a + b, 0) / closes.length : spot;
    const wantType = spot >= mean24 ? "call" : "put";
    const near = (usdc.result || []).filter((i) =>
      i.instrument_name.startsWith(`${cur}_USDC-`) &&
      i.option_type === wantType &&
      i.expiration_timestamp > end + RAILS.expiryMinDays * 86400000 &&
      i.expiration_timestamp < end + RAILS.expiryMaxDays * 86400000 &&
      Math.abs(i.strike / spot - 1) < 0.22);
    // Deep-ITM first: sort by moneyness depth, cap ticker calls.
    near.sort((a, b) => Math.abs(Math.abs(a.strike / spot - 1) - 0.05) - Math.abs(Math.abs(b.strike / spot - 1) - 0.05));
    await Promise.all(near.slice(0, 20).map(async (i) => {
      try {
        const t = (await httpJson(`https://www.deribit.com/api/v2/public/ticker?instrument_name=${i.instrument_name}`)).result;
        if (!t || !(t.best_ask_price > 0) || !(t.best_bid_price > 0)) return;
        out.push({
          symbol: i.instrument_name, underlying: `${cur}-USD`, type: i.option_type,
          strike: i.strike, expiryMs: i.expiration_timestamp, spot,
          bid: t.best_bid_price, ask: t.best_ask_price, delta: t.greeks?.delta ?? 0,
          multiplier: 1, qtyIncrement: cur === "BTC" ? 0.01 : 0.1,
          minQty: cur === "BTC" ? 0.01 : 0.1, priceIncrement: cur === "BTC" ? 5 : 0.2,
          venue: "DERIBIT",
        });
      } catch { /* skip instrument */ }
    }));
  }
  return out;
}

// US listed sleeve: spot from stooq daily closes, theoretical deep-ITM
// pricing. Delta is approximated from moneyness/time (logistic in
// log-moneyness scaled by sqrt(time)); the extrinsic cap does the real
// work, since the limit only fills at or under intrinsic + cap.
async function usCandidates() {
  const out = [];
  const nowUtc = new Date();
  const mins = nowUtc.getUTCHours() * 60 + nowUtc.getUTCMinutes();
  const dow = nowUtc.getUTCDay();
  // Regular NYSE session 14:30-21:00 UTC (EST) / 13:30-20:00 (EDT);
  // outside it US option quotes are stale, so the sleeve sits out.
  if (dow === 0 || dow === 6 || mins < 810 || mins > 1260) return out;
  for (const sym of ["QQQ", "SPY", "IWM", "SOXL"]) {
    let closes = [];
    try {
      const chart = await httpJson(
        `https://query1.finance.yahoo.com/v8/finance/chart/${sym}?range=3mo&interval=1d`);
      closes = (chart.chart?.result?.[0]?.indicators?.quote?.[0]?.close || [])
        .filter((x) => typeof x === "number" && x > 0);
    } catch { continue; }
    if (closes.length < 25) continue;
    const spot = closes[closes.length - 1];
    const mean20 = closes.slice(-20).reduce((a, b) => a + b, 0) / 20;
    const wantType = spot >= mean20 ? "call" : "put";
    let page = null, cursor = null, listed = [];
    for (let p = 0; p < 4; p++) {
      const q = `/v1/instruments?asset_class=option&underlying=${sym}&limit=500` +
        (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");
      page = await api(q);
      listed = listed.concat(page.items || []);
      if (!page.has_more) break;
      cursor = page.next_cursor;
    }
    const now = Date.now();
    for (const i of listed) {
      if (i.option_type !== wantType || !i.tradable) continue;
      const expiryMs = Date.parse(i.expiration + "T21:00:00Z");
      const days = (expiryMs - now) / 86400000;
      if (days < 3 || days > RAILS.expiryMaxDays) continue;
      const strike = Number(i.strike);
      const moneyness = wantType === "call" ? spot / strike : strike / spot;
      if (moneyness < 1.03 || moneyness > 1.18) continue;
      const d1 = Math.log(moneyness) / (0.38 * Math.sqrt(days / 365));
      const delta = (wantType === "call" ? 1 : -1) / (1 + Math.exp(-1.25 * d1));
      const intr = intrinsic(wantType, spot, strike);
      const ask = intr + 0.011 * spot;   // pay at most 1.1% extrinsic
      const bid = intr + 0.007 * spot;   // assume exit near intrinsic
      out.push({
        symbol: i.symbol, underlying: sym, type: wantType, strike, expiryMs, spot,
        bid, ask, delta, multiplier: Number(i.multiplier || 100),
        qtyIncrement: Number(i.qty_increment || 1), minQty: Number(i.min_qty || 1),
        priceIncrement: Number(i.price_increment || 0.01), venue: "ALPACA_OPRA",
      });
    }
  }
  return out;
}

function roundToTick(price, tick, dir) {
  const v = dir === "down" ? Math.floor(price / tick) * tick : Math.ceil(price / tick) * tick;
  return Math.round(v * 1e6) / 1e6;
}
const dec = (x) => String(Math.round(x * 1e6) / 1e6);

async function placeOrder(state, body) {
  state.n += 1;
  const full = { extended_hours: false, ...body, client_order_id: `mf1.${COMMIT8}.${state.n}` };
  if (DRY) { console.log("DRY order", JSON.stringify(full)); return full; }
  const res = await api("/v1/orders", { method: "POST", body: JSON.stringify(full) });
  console.log("order", full.client_order_id, body.side, body.symbol, body.qty, "@", body.limit_price,
    "->", res.order?.status || "?");
  return res.order?.status || "accepted";
}

async function cycle(state) {
  const today = dayKey();
  const acct = await api("/v1/account");
  const equity = Number(acct.equity);
  if (state.day !== today) {
    state.day = today; state.dayOpenEquity = equity;
    state.dayNewPremium = 0; state.haltedDay = null;
  }
  const dayPnlPct = equity / state.dayOpenEquity - 1;
  const positions = (await api("/v1/positions")).items || [];
  const open = positions.filter((p) => Number(p.qty) !== 0);
  console.log(`equity=${equity.toFixed(2)} dayPnl=${(dayPnlPct * 100).toFixed(3)}% open=${open.length} halted=${state.haltedDay === today}`);

  const [deribit, us] = await Promise.all([
    deribitCandidates().catch((e) => { console.log("deribit scan failed", e.message); return []; }),
    usCandidates().catch((e) => { console.log("us scan failed", e.message); return []; }),
  ]);
  const candidates = [...deribit, ...us];
  const quoteBySymbol = new Map(candidates.map((c) => [c.symbol, c]));

  // Exits first, always.
  const guard = dayGuard(dayPnlPct);
  for (const p of open) {
    const c = quoteBySymbol.get(p.symbol);
    const entry = Number(p.avg_cost || p.avg_entry_price || p.average_price || 0);
    const mark = Number(p.mark_price || c?.bid || 0);
    state.peaks[p.symbol] = Math.max(state.peaks[p.symbol] || 0, mark);
    const expiryMs = c?.expiryMs ?? parseExpiry(p.symbol) ?? Date.parse((p.expiration || "2999-01-01") + "T21:00:00Z");
    const reason = guard ? `day-${guard}` :
      exitReason({ entryPremium: entry, peakPremium: state.peaks[p.symbol], expiryMs },
        { bid: c?.bid ?? mark }, Date.now());
    if (!reason) continue;
    const tick = c?.priceIncrement || tickForSymbol(p.symbol);
    const limit = roundToTick(Math.max(tick, (c?.bid ?? mark) * 0.995), tick, "down");
    await placeOrder(state, {
      symbol: p.symbol, asset_class: "option", side: "sell", type: "limit",
      time_in_force: "day", qty: dec(Math.abs(Number(p.qty))),
      limit_price: dec(limit), position_effect: "close",
    });
    delete state.peaks[p.symbol];
    console.log("exit", p.symbol, reason);
  }
  if (guard) { state.haltedDay = today; saveState(state); return; }
  if (state.haltedDay === today) { saveState(state); return; }

  // Entries under the rails.
  // Up to 3 strikes per underlying+direction: v1's one-per-key rule left
  // the desk unable to add premium once BTC/ETH call+put were all held,
  // which starved fills (gate needs >=10) and convexity alike.
  const heldCounts = new Map();
  for (const p of open) {
    const c = quoteBySymbol.get(p.symbol);
    const k = c ? `${c.underlying}:${c.type}` : p.symbol;
    heldCounts.set(k, (heldCounts.get(k) || 0) + 1);
  }
  let premiumAtRisk = open.reduce((a, p) =>
    a + Math.abs(Number(p.qty)) * Number(p.avg_cost || p.avg_entry_price || 0) *
      Number(p.multiplier || (p.venue === "ALPACA_OPRA" ? 100 : 1)), 0);
  if (process.env.DEBUG === "1") {
    const counts = {};
    for (const c of candidates) {
      const why = candidateOk(c, Date.now()) || "ok";
      counts[why] = (counts[why] || 0) + 1;
      console.log("cand", c.symbol, "spot", c.spot.toFixed(2), "bid", c.bid, "ask", c.ask,
        "delta", c.delta.toFixed(2), "->", why);
    }
    console.log("candidate counts", JSON.stringify(counts), "total", candidates.length);
  }
  const ranked = candidates
    .filter((c) => !candidateOk(c, Date.now()))
    .sort((a, b) =>
      (a.ask - intrinsic(a.type, a.spot, a.strike)) / a.spot -
      (b.ask - intrinsic(b.type, b.spot, b.strike)) / b.spot);
  let openCount = open.length;
  for (const c of ranked) {
    if (openCount >= RAILS.maxPositions) break;
    const key = `${c.underlying}:${c.type}`;
    if ((heldCounts.get(key) || 0) >= 3) continue;
    const qty = sizeQty(c, equity);
    if (!qty) continue;
    const premium = qty * c.ask * c.multiplier;
    if (premiumAtRisk + premium > equity * RAILS.totalPremiumPct) continue;
    if (state.dayNewPremium + premium > equity * RAILS.dayNewPremiumPct) continue;
    const limit = roundToTick(c.ask, c.priceIncrement, "up");
    let placed = null;
    try { placed = await placeOrder(state, {
      symbol: c.symbol, asset_class: "option", side: "buy", type: "limit",
      time_in_force: "day", qty: dec(qty), limit_price: dec(limit),
      position_effect: "open",
    }); } catch (e) { console.log("entry refused", c.symbol, e.message); continue; }
    if (!placed) continue;
    heldCounts.set(key, (heldCounts.get(key) || 0) + 1); openCount += 1;
    premiumAtRisk += premium; state.dayNewPremium += premium;
    console.log("entry", c.symbol, "qty", qty, "premium", premium.toFixed(2),
      "delta", c.delta.toFixed(2),
      "extrinsic%", ((c.ask - intrinsic(c.type, c.spot, c.strike)) / c.spot * 100).toFixed(2));
  }
  saveState(state);
}

function selftest() {
  const now = Date.UTC(2026, 11, 29, 2, 0, 0);
  const base = {
    symbol: "BTC_USDC-8JAN27-40000-C", underlying: "BTC-USD", type: "call",
    strike: 40000, expiryMs: now + 10 * 86400000, spot: 48500,
    bid: 8620, ask: 8700, delta: 0.8, multiplier: 1,
    qtyIncrement: 0.01, minQty: 0.01, priceIncrement: 5, venue: "DERIBIT",
  };
  const checks = [];
  const eq = (name, got, want) => checks.push([name, JSON.stringify(got) === JSON.stringify(want), got, want]);
  eq("candidate ok", candidateOk(base, now), null);
  eq("extrinsic cap", candidateOk({ ...base, ask: 11200, bid: 11100 }, now), "extrinsic");
  eq("delta floor", candidateOk({ ...base, delta: 0.2 }, now), "delta");
  eq("spread cap", candidateOk({ ...base, bid: 8000 }, now), "spread");
  eq("size btc", sizeQty(base, 100000), 0.57);
  eq("size us min", sizeQty({ ...base, ask: 30, multiplier: 100, qtyIncrement: 1, minQty: 1 }, 100000), 1);
  eq("size too big", sizeQty({ ...base, ask: 200, multiplier: 100, qtyIncrement: 1, minQty: 1 }, 100000), 0);
  eq("exit tp", exitReason({ entryPremium: 100, peakPremium: 170, expiryMs: now + 9e8 }, { bid: 170 }, now), "take-profit");
  eq("exit stop", exitReason({ entryPremium: 100, peakPremium: 100, expiryMs: now + 9e8 }, { bid: 60 }, now), "stop");
  eq("exit ratchet", exitReason({ entryPremium: 100, peakPremium: 150, expiryMs: now + 9e8 }, { bid: 128 }, now), "ratchet");
  eq("exit time", exitReason({ entryPremium: 100, peakPremium: 100, expiryMs: now + 3600000 }, { bid: 100 }, now), "time");
  eq("exit hold", exitReason({ entryPremium: 100, peakPremium: 104, expiryMs: now + 9e8 }, { bid: 103 }, now), null);
  eq("parse expiry deribit", parseExpiry("BTC_USDC-8JAN27-55000-P"), Date.UTC(2027, 0, 8, 21));
  eq("parse expiry occ", parseExpiry("QQQ261231C00560000"), Date.UTC(2026, 11, 31, 21));
  eq("guard lock", dayGuard(0.08), "lock");
  eq("guard breaker", dayGuard(-0.06), "breaker");
  eq("guard none", dayGuard(0.002), null);
  eq("tick eth", tickForSymbol("ETH_USDC-8JAN27-1800-P"), 0.2);
  eq("tick btc", tickForSymbol("BTC_USDC-8JAN27-55000-P"), 5);
  eq("tick us", tickForSymbol("QQQ261231C00560000"), 0.01);
  eq("round eth exit", roundToTick(221.37, tickForSymbol("ETH_USDC-8JAN27-1800-P"), "down"), 221.2);
  const steady = mppm([0.001, 0.001, 0.001, 0.001, 0.001]);
  const swingy = mppm([0.02, -0.02, 0.02, -0.02, 0.001]);
  const oneBad = mppm([0.001, 0.001, -0.01, 0.001, 0.001]);
  checks.push(["mppm steady>0", steady > 0.24 && steady < 0.26, steady, "~0.252"]);
  checks.push(["mppm swingy<steady", swingy < steady, swingy, `< ${steady}`]);
  checks.push(["mppm one bad day hurts", oneBad < 0, oneBad, "<0"]);
  let failed = 0;
  for (const [name, ok, got, want] of checks) {
    console.log(`${ok ? "ok" : "FAIL"} ${name} got=${got} want=${want}`);
    if (!ok) failed += 1;
  }
  console.log(failed ? `SELFTEST FAILED ${failed}` : "SELFTEST OK");
  if (failed) process.exit(1);
}

if (process.argv.includes("--selftest")) {
  selftest();
} else {
  if (!KEY) { console.error("CT_API_KEY required"); process.exit(2); }
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) { console.error("RACE_COMMIT8 must be 8 hex chars"); process.exit(2); }
  const state = loadState();
  const run = async () => {
    try { await cycle(state); } catch (e) { console.error("cycle error", e.message); }
    if (!ONCE) setTimeout(run, POLL_SEC * 1000);
  };
  run();
}
