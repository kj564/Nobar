// Vercel Function entry for the Nobar resolver (non-CF egress via AWS sin1).
// Resolver-only by design: /mp4 is disabled in the handler so video bytes
// never flow through Vercel (Fast Origin Transfer guard — that limit paused
// this project once before). Playback is raw from the browser + SW Referer.
import { handle } from "../_lib/nobar-handler";

export const config = { maxDuration: 60 };

// Simple per-instance rate limit: 60 req/min/IP. Instances are ephemeral,
// so this is a abuse brake, not a hard quota.
const hits = new Map<string, { n: number; reset: number }>();

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const cur = hits.get(ip);
  if (!cur || cur.reset < now) {
    hits.set(ip, { n: 1, reset: now + 60_000 });
    return false;
  }
  cur.n += 1;
  return cur.n > 60;
}

function cacheControlFor(path: string): string | null {
  if (path === "/mzfi/resolve" || path === "/lk21/resolve")
    return "public, s-maxage=3600, stale-while-revalidate=86400";
  if (path === "/lk21/search")
    return "public, s-maxage=3600, stale-while-revalidate=86400";
  if (path === "/subtitle")
    return "public, s-maxage=86400, stale-while-revalidate=604800";
  return null;
}

export default {
  async fetch(req: Request): Promise<Response> {
    if (process.env.NOBAR_RESOLVER_DISABLED === "1") {
      return Response.json({ error: "resolver disabled" }, { status: 503 });
    }
    const ip =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    if (rateLimited(ip)) {
      return Response.json({ error: "rate limited" }, { status: 429 });
    }

    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/api\/nobar/, "") || "/health";
    const inner = new Request(
      `https://resolver.internal${path}${url.search}`,
      req
    );
    const res = await handle(inner);

    const cc = res.ok ? cacheControlFor(path) : null;
    if (!cc) return res;
    const headers = new Headers(res.headers);
    headers.set("Cache-Control", cc);
    return new Response(res.body, { status: res.status, headers });
  },
};
