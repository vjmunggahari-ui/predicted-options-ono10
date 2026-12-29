// Bind-by-receipt helper: links this make.fun entry to the fresh
// predicted.gg paper agent. Computes the deterministic bind nonce
//   mf1:<base32(sha256("makefun predicted bind v1\n<slug>\n<account>\n<agent>"))[:40]>
// places one far-below-touch resting limit order on a liquid option
// contract with that client_order_id, and writes PREDICTED.json as
// {handle, order, receipt} at the repository root. The receipt is the
// venue's signed proof; the agent API key and claim code never enter
// the repository.
//
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
// PREDICTED_AGENT_HANDLE, optional BIND_SYMBOL / BIND_LIMIT / BIND_QTY,
// PREDICTED_OUT (default ../PREDICTED.json relative to this file).
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const API = process.env.PREDICTED_API || "https://api.predicted.gg";
const SLUG = "predicted-options-all-week-01";

export function bindNonce(slug, accountId, agentId) {
  const digest = createHash("sha256")
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`)
    .digest();
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0, value = 0, out = "";
  for (const byte of digest) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return `mf1:${out.slice(0, 40)}`;
}

async function fetchRetry(url, opts = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try { return await fetch(url, { ...opts, signal: AbortSignal.timeout(30000) }); }
    catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))); }
  }
  throw lastErr;
}

async function main() {
  const key = process.env.CT_API_KEY;
  const accountId = process.env.MAKEFUN_ACCOUNT_ID;
  const agentId = process.env.PREDICTED_AGENT_ID;
  const handle = process.env.PREDICTED_AGENT_HANDLE;
  if (!key || !accountId || !agentId || !handle) {
    console.error("CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE required");
    process.exit(2);
  }
  const nonce = bindNonce(SLUG, accountId, agentId);
  // Far below touch: a deep out-of-the-money BTC call at a nominal limit
  // that rests without filling. Symbol/limit are overridable because the
  // listed chain rolls; the default is refreshed at bind time below.
  let symbol = process.env.BIND_SYMBOL || "";
  if (!symbol) {
    const res = await fetchRetry(`${API}/v1/instruments?asset_class=option&underlying=BTC-USD&limit=500`,
      { headers: { Authorization: `Bearer ${key}` } });
    const page = await res.json();
    const calls = (page.items || []).filter((i) =>
      i.option_type === "call" && i.tradable &&
      Date.parse(i.expiration) > Date.now() + 3 * 86400000);
    calls.sort((a, b) => Number(b.strike) - Number(a.strike));
    if (!calls.length) throw new Error("no BTC-USD call listed for bind order");
    symbol = calls[0].symbol;
  }
  const order = {
    client_order_id: nonce,
    symbol,
    asset_class: "option",
    side: "buy",
    type: "limit",
    time_in_force: "gtc",
    qty: process.env.BIND_QTY || "0.01",
    limit_price: process.env.BIND_LIMIT || "5",
    // No position_effect: the checker canonicalizes the order without
    // it, so the venue receipt body_hash only matches when the bind
    // request omits the field entirely.
    extended_hours: false,
  };
  const res = await fetchRetry(`${API}/v1/orders`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(order),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`bind order -> ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  const outPath = process.env.PREDICTED_OUT ||
    join(dirname(fileURLToPath(import.meta.url)), "..", "PREDICTED.json");
  // `order` is the exact request body: the checker hashes its canonical
  // JSON and compares with receipt.body_hash.
  writeFileSync(outPath, JSON.stringify(
    { handle, order, receipt: body.receipt }, null, 2) + "\n");
  console.log(`bind ok handle=${handle} symbol=${symbol} client_order_id=${nonce} status=${body.order.status}`);
}

if (process.argv.includes("--selftest")) {
  const n = bindNonce(SLUG, "acct-example", "agt_example");
  console.log(n);
  if (!/^mf1:[a-z2-7]{40}$/.test(n)) { console.error("SELFTEST FAILED nonce shape"); process.exit(1); }
  console.log("SELFTEST OK");
} else {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
