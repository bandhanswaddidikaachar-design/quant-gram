#!/usr/bin/env node
/**
 * QuantGram `gram-media` service entrypoint.
 *
 * Local: node services/gram-media/src/index.mjs
 * Env:
 *   QUANT_GRAM_PORT (default 4320)
 *   QUANT_GRAM_BIND (default 127.0.0.1)
 *   QUANT_GRAM_DB_PATH (default .data/quant-gram.sqlite)
 *   QUANT_GRAM_SEED_DEMO (default true)
 */

import { resolve } from "node:path";
import { createGramMediaServer } from "./server.mjs";

const port = Number(process.env.QUANT_GRAM_PORT || 4320);
const bind = process.env.QUANT_GRAM_BIND || "127.0.0.1";
const dbPath = process.env.QUANT_GRAM_DB_PATH || resolve(".data", "quant-gram.sqlite");
const seedDemo = process.env.QUANT_GRAM_SEED_DEMO !== "false";

const app = createGramMediaServer({ dbPath, seedDemo });
const { url } = await app.listen(port, bind);

console.log(
  `quant-gram gram-media listening on ${url} [WAL=${app.service.getJournalMode()} | db=${dbPath}]`,
);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    await app.close();
    process.exit(0);
  });
}
