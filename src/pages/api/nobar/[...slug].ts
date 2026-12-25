// Vercel resolver entry (Pages API route — omitted from static export,
// served as a Function on Vercel with non-CF egress via AWS sin1).
// /mp4 proxy enabled (owner decision 2026-12-18): bcdnxw Referer gate
// makes raw browser playback impossible; CF/Gcore egress blocked.
// Quota guards: hakunaymatata hosts only, kill switch env, rate limit.
import type { NextApiRequest, NextApiResponse } from "next";
import { handle } from "../../../lib/nobar-handler";

export const config = { api: { bodyParser: false }, maxDuration: 60 };

// Simple per-instance rate limit: 60 req/min/IP (abuse brake, not quota).
const hits = new Map<string, { n: number; reset: number }>();

function rateLimited(ip: string, limit = 60): boolean {
  const now = Date.now();
  const cur = hits.get(ip);
  if (!cur || cur.reset < now) {
    hits.set(ip, { n: 1, reset: now + 60_000 });
    return false;
  }
  cur.n += 1;
  return cur.n > limit;
}

function cacheControlFor(path: string): string | null {
  if (
    path === "/mzfi/resolve" ||
    path === "/lk21/resolve" ||
    path === "/lk21/search"
  )
    return "no-store"; // resolve results must never CDN-cache: stale promo source survived filter deploy (Spider-Verse TV, 25 Dec)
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
  const isMp4 = (req.url || "").includes("/mp4");
  if (rateLimited(ip, isMp4 ? 600 : 60)) {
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
  let body: string | undefined;
  if (req.method === "POST") {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    body = Buffer.concat(chunks).toString("utf8") || undefined;
  }
  const inner = new Request(`https://resolver.internal${path}${url.search}`, {
    method: req.method || "GET",
    headers,
    body,
  });
  const out = await handle(inner);

  res.status(out.status);
  out.headers.forEach((v, k) => res.setHeader(k, v));
  const cc = out.ok ? cacheControlFor(path) : null;
  if (cc) res.setHeader("Cache-Control", cc);
  if (out.body) {
    const { Readable } = await import("stream");
    Readable.fromWeb(out.body as any).pipe(res);
  } else {
    res.end();
  }
}
