/**
 * Local API proxy that bridges Claude Agent SDK with ppio API.
 *
 * The SDK sends auth via "Authorization: Bearer <token>" header,
 * but ppio expects "x-api-key: <token>". This proxy translates between them.
 */

const PPIO_BASE = process.env.PPIO_API_URL || "http://model.mify.ai.srv/anthropic";
const PPIO_KEY = process.env.PPIO_API_KEY || "";
const PORT = parseInt(process.env.PROXY_PORT || "18090", 10);

if (!PPIO_KEY) {
  console.error("ERROR: PPIO_API_KEY is required");
  process.exit(1);
}

const TIMEOUT_MS = 180_000; // 3 minutes — matches Claude bot query timeout
const MAX_RETRIES = 2;

const server = Bun.serve({
  port: PORT,
  idleTimeout: 200, // seconds, keep connections alive
  async fetch(req) {
    const url = new URL(req.url);
    const target = `${PPIO_BASE}${url.pathname}${url.search}`;
    const isStreaming = url.pathname.includes("/messages");

    // Extract API key from Authorization header if x-api-key is missing
    let apiKey = req.headers.get("x-api-key") || "";
    if (!apiKey) {
      const auth = req.headers.get("authorization") || "";
      if (auth.startsWith("Bearer ")) {
        apiKey = auth.slice(7);
      }
    }
    if (!apiKey) apiKey = PPIO_KEY;

    // Build forwarded headers
    const headers: Record<string, string> = {
      "x-api-key": apiKey,
      "content-type": req.headers.get("content-type") || "application/json",
    };
    const version = req.headers.get("anthropic-version");
    if (version) headers["anthropic-version"] = version;
    const beta = req.headers.get("anthropic-beta");
    if (beta) headers["anthropic-beta"] = beta;

    // Read body once (can't re-read a stream)
    const body = req.body ? await req.arrayBuffer() : undefined;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        const resp = await fetch(target, {
          method: req.method,
          headers,
          body,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        return new Response(resp.body, {
          status: resp.status,
          headers: resp.headers,
        });
      } catch (err) {
        const isTimeout = String(err).includes("Timeout") || String(err).includes("timed out");
        if (isTimeout && attempt < MAX_RETRIES) {
          console.warn(`Proxy timeout (attempt ${attempt + 1}/${MAX_RETRIES + 1}), retrying...`);
          continue;
        }
        console.error(`Proxy error: ${err}`);
        return new Response(JSON.stringify({ error: String(err) }), {
          status: 502,
        });
      }
    }

    // Should never reach here
    return new Response(JSON.stringify({ error: "Max retries exceeded" }), { status: 502 });
  },
});

console.log(`API proxy running on port ${PORT} -> ${PPIO_BASE}`);
