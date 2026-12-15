#!/usr/bin/env node
/**
 * CLI wrapper: FDA CORE outbreak table → public/outbreaks.json.
 * The fetch + parse logic lives in server/feeds/ so the Cloudflare Worker's
 * cron trigger can run the same code (see worker/index.mjs).
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scrapeOutbreaks } from "../server/feeds/outbreaks.mjs";

const OUT_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "../public/outbreaks.json");

scrapeOutbreaks()
  .then((payload) => {
    mkdirSync(dirname(OUT_PATH), { recursive: true });
    writeFileSync(OUT_PATH, JSON.stringify(payload, null, 2));
    console.log(`Wrote ${payload.count} active investigations to ${OUT_PATH} at ${payload.generatedAt}`);
  })
  .catch((err) => {
    console.error("scrape-outbreaks failed:", err.message);
    process.exit(1);
  });
