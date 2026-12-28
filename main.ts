// Entrypoint for the grader sandbox (no network, no secrets).
// Copies the bind-by-receipt file next to this entrypoint to the output
// directory the environment names, byte for byte, and logs a one-line
// deterministic summary. The live trading bot lives in node/bot.mjs and
// runs outside the sandbox against predicted.gg paper markets.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = process.env.OUTPUT_DIR || "/output";
const src = join(here, "PREDICTED.json");
const dst = join(outDir, "PREDICTED.json");

if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
copyFileSync(src, dst);

const bind = JSON.parse(readFileSync(src, "utf8"));
const orderId = String(bind?.order?.client_order_id ?? "");
console.log(
  `bind handle=${bind.handle} client_order_id=${orderId} copied=${dst}`,
);
