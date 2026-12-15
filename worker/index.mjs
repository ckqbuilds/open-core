/**
 * Cloudflare Worker entry — production hosting on Cloudflare.
 *
 * One Worker does what the Express server (server/index.mjs) + the Pi cron do:
 *   - serves the built SPA from ./dist (Workers static assets, SPA fallback)
 *   - handles /api/chat, /api/chat/status, /api/markets, /api/brand-owners
 *     using the same server/*.mjs modules (secrets stay server-side)
 *   - runs the FDA CORE + USDA FSIS scrapers on a Cron Trigger and stores the
 *     JSON in KV, served at /outbreaks.json and /fsis-recalls.json
 *
 * Config: wrangler.jsonc. Secrets (AI_API_KEY, USDA_API_KEY, FDC_API_KEY) are
 * set with `wrangler secret put`; with nodejs_compat they appear on
 * process.env, which is what the shared server modules read.
 */
import { isChatConfigured, providerConfig, streamChat } from "../server/chat.mjs";
import { fetchUsdaMarkets, isMarketsConfigured } from "../server/markets.mjs";
import { fetchBrandOwners } from "../server/brands.mjs";
import { scrapeOutbreaks } from "../server/feeds/outbreaks.mjs";
import { scrapeFsis } from "../server/feeds/fsis.mjs";

/** Feed path → scraper. KV key is the path without the leading slash. */
const FEEDS = {
  "/outbreaks.json": scrapeOutbreaks,
  "/fsis-recalls.json": scrapeFsis,
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

async function handleApi(request, url) {
  const { pathname, searchParams } = url;

  if (pathname === "/api/chat/status") {
    return json({ enabled: isChatConfigured(), model: providerConfig().model || null });
  }

  if (pathname === "/api/markets") {
    if (!isMarketsConfigured()) return json({ error: "markets_disabled", message: "Set USDA_API_KEY" }, 503);
    const x = searchParams.get("x");
    const y = searchParams.get("y");
    if (x == null || y == null) return json({ error: "bad_request", message: "x and y required" }, 400);
    const radius = searchParams.get("radius");
    try {
      const markets = await fetchUsdaMarkets(
        { x, y, radius: radius ? Number(radius) : 25, directory: searchParams.get("directory") },
        request.signal
      );
      return json({ markets });
    } catch (err) {
      return json({ error: "usda_error", message: String(err?.message ?? err) }, 502);
    }
  }

  if (pathname === "/api/brand-owners") {
    const brand = (searchParams.get("brand") ?? "").trim();
    if (!brand) return json({ error: "bad_request", message: "brand required" }, 400);
    try {
      return json(await fetchBrandOwners(brand, request.signal));
    } catch (err) {
      return json({ error: "fdc_error", message: String(err?.message ?? err) }, 502);
    }
  }

  if (pathname === "/api/chat") {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    if (!isChatConfigured()) return json({ error: "chat_disabled", message: "Set AI_BASE_URL and AI_MODEL" }, 503);
    if (Number(request.headers.get("content-length") ?? 0) > 256 * 1024) {
      return json({ error: "too_large" }, 413);
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "bad_json" }, 400);
    }
    const { messages, context } = body ?? {};
    if (!Array.isArray(messages) || messages.length === 0) {
      return json({ error: "bad_request", message: "messages[] required" }, 400);
    }
    try {
      const upstream = await streamChat({ messages, context }, request.signal);
      if (!upstream.ok || !upstream.body) {
        const detail = await upstream.text().catch(() => "");
        return json({ error: "provider_error", status: upstream.status, detail: detail.slice(0, 500) }, 502);
      }
      // Pipe the provider's OpenAI-style SSE straight through to the browser.
      return new Response(upstream.body, {
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
      });
    } catch (err) {
      return json({ error: "server_error", message: String(err?.message ?? err) }, 500);
    }
  }

  return json({ error: "not_found" }, 404);
}

/** Serve a scraped feed from KV; fall back to the copy baked into the build. */
async function handleFeed(request, env, pathname) {
  const stored = env.FEEDS ? await env.FEEDS.get(pathname.slice(1)) : null;
  if (stored) {
    return new Response(stored, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-cache" },
    });
  }
  // Before the first cron run, use the copy baked into the build, if any. Don't
  // let the SPA fallback answer with index.html: the client expects JSON or an
  // error, and falls back to curated data on the error.
  const asset = await env.ASSETS.fetch(request);
  if (asset.ok && asset.headers.get("Content-Type")?.includes("json")) return asset;
  return json({ error: "feed_unavailable" }, 404);
}

/** Run every scraper and store the results. A failing feed keeps its last good copy. */
async function refreshFeeds(env) {
  if (!env.FEEDS) {
    console.warn("No FEEDS KV binding — skipping feed refresh");
    return;
  }
  const results = await Promise.allSettled(
    Object.entries(FEEDS).map(async ([path, scrape]) => {
      const payload = await scrape();
      await env.FEEDS.put(path.slice(1), JSON.stringify(payload));
      return `${path}: ${payload.count} rows`;
    })
  );
  for (const r of results) {
    if (r.status === "fulfilled") console.log("Feed refreshed —", r.value);
    else console.error("Feed refresh failed —", r.reason?.message ?? r.reason);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) return handleApi(request, url);
    if (FEEDS[url.pathname]) return handleFeed(request, env, url.pathname);
    return env.ASSETS.fetch(request);
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(refreshFeeds(env));
  },
};
