// Vercel resolver entry (Pages API route — omitted from static export,
// served as a Function on Vercel with non-CF egress via AWS sin1).
// Resolver-only: /mp4 is disabled in the handler so video bytes never flow
// through Vercel (Fast Origin Transfer guard). Playback is raw from the
// browser + Service Worker Referer.
import type { NextApiRequest, NextApiResponse } from "next";
import { handle } from "../../../lib/nobar-handler";

export const config = { api: { bodyParser: false }, maxDuration: 60 };

// Simple per-instance rate limit: 60 req/min/IP (abuse brake, not quota).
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
  if (
    path === "/mzfi/resolve" ||
    path === "/lk21/resolve" ||
    path === "/lk21/search"
  )
    return "public, s-maxage=3600, stale-while-revalidate=86400";
  if (path === "/subtitle")
    return "public, s-maxage=86400, stale-while-revalidate=604800";
  return null;
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse
) {
  if (process.env.NOBAR_RESOLVER_DISABLED === "1") {
    res.status(503).json({ error: "resolver disabled" });
    return;
  }
  const ip =
    (req.headers["x-forwarded-for"] as string | undefined)
      ?.split(",")[0]
      ?.trim() ||
    req.socket.remoteAddress ||
    "unknown";
  if (rateLimited(ip)) {
    res.status(429).json({ error: "rate limited" });
    return;
  }

  const url = new URL(req.url || "/", "https://resolver.internal");
  let path = url.pathname.replace(/^\/api\/nobar/, "") || "/health";
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);

  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers.set(k, v);
  }
  const inner = new Request(`https://resolver.internal${path}${url.search}`, {
    method: req.method || "GET",
    headers,
  });
  const out = await handle(inner);

  res.status(out.status);
  out.headers.forEach((v, k) => res.setHeader(k, v));
  const cc = out.ok ? cacheControlFor(path) : null;
  if (cc) res.setHeader("Cache-Control", cc);
  const body = Buffer.from(await out.arrayBuffer());
  res.end(body);
}
