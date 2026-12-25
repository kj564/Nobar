const CDN_PROXY_URL = process.env.NEXT_PUBLIC_CDN_PROXY_URL || "";
const CDN_PROXY_PORT = "3003";
const isStaticMode = typeof window !== "undefined" && (window.location.hostname.includes("github.io") || CDN_PROXY_URL.length > 0);

// ── nobar-proxy (non-CF backend) — hakunaymatata full support ──
// Runs the mzfi resolver (play v1 + play/v2 crypto session) + lk21 + /mp4
// + /subtitle on a host whose IP is not blocked (bcdnxw/mzfi block CF IPs;
// the browser Origin check forbids play/v2 from the page — server-side only).
// Canonical env: NEXT_PUBLIC_NOBAR_PROXY_URL. The deploy doc historically
// sets NEXT_PUBLIC_LK21_RESOLVER_URL / NEXT_PUBLIC_BCDNXW_PROXY_URL to the
// same bundle — both accepted. Dev (non-static) goes through the local
// gateway with XTransformPort=3005, so hakunaymatata works without any env.
const NOBAR_PROXY_PORT = "3005";
const nobarProxyUrl =
  process.env.NEXT_PUBLIC_NOBAR_PROXY_URL ||
  process.env.NEXT_PUBLIC_LK21_RESOLVER_URL ||
  process.env.NEXT_PUBLIC_BCDNXW_PROXY_URL ||
  // Default: resolver on Vercel (project nobar-stream, region sin1, egress
  // AWS — not blocked by enacdn like CF IPs). Public URL, not a secret.
  // /mp4 is disabled there; playback is raw from the browser.
  "https://nobar-stream.vercel.app/api/nobar";

function nobarProxyPath(path: string): string {
  // Next trailingSlash 308-redirects /mzfi/resolve -> /mzfi/resolve/ and the
  // redirect response carries no CORS headers, so browser fetch dies with
  // "Failed to fetch". Always call the trailing-slash form directly.
  const slashed = path.replace(/^([^?]*[^/?])(\?|$)/, "$1/$2");
  // Cache-bust resolve/search JSON: TV browsers held pre-filter mzfi promo
  // responses in HTTP cache long after resolver fixes deployed.
  const sep2 = slashed.includes("?") ? "&" : "?";
  const busted = `${slashed}${sep2}_cb=${Date.now()}`;
  if (nobarProxyUrl) return `${nobarProxyUrl}${busted}`;
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}XTransformPort=${NOBAR_PROXY_PORT}`;
}

// nobar-proxy is reachable when: an explicit URL is configured (static) or
// we're in dev and the local gateway can forward XTransformPort=3005.
function hasNobarProxy(): boolean {
  return !!nobarProxyUrl || !isStaticMode;
}

function proxyUrl(path: string): string {
  if (isStaticMode && CDN_PROXY_URL) return `${CDN_PROXY_URL}${path}`;
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}XTransformPort=${CDN_PROXY_PORT}`;
}

// Lazy-load mzfi resolver (ad-free: mb_token cookie + SW Referer injection).
let resolveMzfiClient: typeof import("./mzfi-client").resolveMzfiClient | null = null;
async function getMzfiClient() {
  if (!resolveMzfiClient) {
    resolveMzfiClient = (await import("./mzfi-client")).resolveMzfiClient;
  }
  return resolveMzfiClient;
}

// Debug trace for ?debug=1 (read by NativePlayer). One line per resolve step.
const resolveDebugLog: string[] = [];
export function getResolveDebug(): string[] { return [...resolveDebugLog]; }
function dbg(line: string) { resolveDebugLog.push(line); console.log("[NOBAR-DBG]", line); }

// Subtitle fallback: when the resolved subtitles lack Indonesian/English,
// ask the Worker for OpenSubtitles tracks (cached at the edge; [] when no
// API key is configured). Merged + de-duplicated by language. Returns the
// input unchanged when both languages are already present (no fetch).
async function ensureSubtitles(
  subs: Array<{ language: string; url: string }>,
  tmdbId: number,
  kind: "movie" | "tv",
  season: number,
  episode: number
): Promise<Array<{ language: string; url: string }>> {
  const hasId = subs.some((s) => /indones|bahasa|^id$/i.test(s.language || ""));
  const hasEn = subs.some((s) => /english|^en$/i.test(s.language || ""));
  if (hasId && hasEn) return subs;
  try {
    const params = new URLSearchParams({ tmdbId: String(tmdbId), type: kind, season: String(season), episode: String(episode) });
    const res = await fetch(proxyUrl(`/subtitles?${params}`), { signal: AbortSignal.timeout(10000) });
    if (!res.ok) return subs;
    const data = await res.json();
    const extra: Array<{ language: string; url: string }> = data.subtitles || [];
    if (extra.length === 0) return subs;
    const seen = new Set(subs.map((s) => (s.language || "").toLowerCase()));
    const merged = [...subs];
    for (const s of extra) {
      const key = (s.language || "").toLowerCase();
      if (s.url && !seen.has(key)) {
        seen.add(key);
        merged.push(s);
      }
    }
    if (merged.length > subs.length) {
      console.log(`[NOBAR] Subtitle fallback added ${merged.length - subs.length} track(s) from OpenSubtitles`);
    }
    return merged;
  } catch (e) {
    console.warn("[NOBAR] Subtitle fallback failed:", e);
    return subs;
  }
}

export async function resolveStream(
  tmdbId: number,
  kind: "movie" | "tv" = "movie",
  season: number = 1,
  episode: number = 1,
  title?: string,
  year?: string,
  runtimeMin?: number
): Promise<{
  sources: Array<{ quality: string; url: string; provider: string; type: string; auth?: any }>;
  subtitles: Array<{ language: string; url: string }>;
  embedUrl?: string | null;
}> {
  const result = await resolveStreamInner(tmdbId, kind, season, episode, title, year, runtimeMin);
  // No video → subtitles are useless; skip the fallback fetch.
  if (!result.sources?.length) return result;
  return {
    ...result,
    subtitles: await ensureSubtitles(result.subtitles || [], tmdbId, kind, season, episode),
  };
}

// ── mzfi / hakunaymatata via the non-CF nobar-proxy ──
// The proxy runs the RE'd mzfi pipeline server-side: token → search →
// play (v1, then play/v2 with the ECDH+HKDF+HMAC crypto session; the
// server can send Origin+Referer mzfi.me which browsers cannot) →
// bcdnxw MP4/HLS URLs + cacdn captions (SRT→VTT via /subtitle).
// `via` in the response tells which path hit (v1/v2). Sources come back
// as raw bcdnxw URLs — the Service Worker injects Referer:mzfi.me so the
// browser plays them direct (zero proxy egress) — plus a proxied variant
// appended as fallback (NativePlayer advances to the next source on error).
async function tryMzfiServer(
  title?: string,
  year?: string,
  kind: "movie" | "tv" = "movie",
  season: number = 1,
  episode: number = 1,
  runtimeMin?: number
): Promise<null | {
  sources: Array<{ quality: string; url: string; provider: string; type: string; auth?: any }>;
  subtitles: Array<{ language: string; url: string }>;
  embedUrl?: string | null;
}> {
  if (!title) return null;
  if (isStaticMode && !nobarProxyUrl) return null;
  if (!hasNobarProxy()) return null;

  const params = new URLSearchParams({
    title,
    kind,
    season: String(season),
    episode: String(episode),
    ...(year ? { year } : {}),
    ...(runtimeMin ? { runtime: String(runtimeMin) } : {}),
  });
  try {
    const res = await fetch(nobarProxyPath(`/mzfi/resolve?${params}`), {
      signal: AbortSignal.timeout(25000), cache: "no-store",
    });
    if (!res.ok) {
      dbg(`mzfi-server: HTTP ${res.status}`);
      return null;
    }
    const data = await res.json();
    if (data.sources?.length > 0) {
      console.log(
        `[NOBAR] mzfi (hakunaymatata) resolved via non-CF proxy: via=${data.via}${data.cached ? " cached" : ""}, ${data.sources.length} sources`
      );
      dbg(`mzfi-server: ${data.sources.length} sources via=${data.via}${data.cached ? " (cached)" : ""}`);
      // Absolutize subtitle URLs (the proxy returns /subtitle?url=...).
      const subtitles = (data.subtitles || [])
        .filter((s: any) => s?.url)
        .map((s: any) => ({
          language: s.language,
          url: s.url.startsWith("/") ? nobarProxyPath(s.url) : s.url,
        }));
      // Raw bcdnxw first (SW Referer injection, zero egress); proxied
      // variant appended — the player's error recovery advances on failure.
      // bcdnxw Referer gate: raw browser playback gets 429, so route
      // hakunaymatata MP4s through the Vercel /mp4 proxy (Referer mzfi).
      const sources = (data.sources || [])
        .filter((s: any) => s?.url)
        .map((s: any) =>
          s.url.includes("hakunaymatata.com")
            ? { ...s, url: nobarProxyPath(`/mp4?url=${encodeURIComponent(s.url)}`) }
            : s
        );
      return { sources, subtitles, embedUrl: null };
    }
    if (data.note) {
      dbg(`mzfi-server: empty (${data.note})`);
      console.log("[NOBAR] mzfi proxy:", data.note);
    }
  } catch (e) {
    dbg(`mzfi-server: error ${String(e).slice(0, 80)}`);
    console.warn("[NOBAR] mzfi proxy failed:", e);
  }
  return null;
}

async function resolveStreamInner(
  tmdbId: number,
  kind: "movie" | "tv" = "movie",
  season: number = 1,
  episode: number = 1,
  title?: string,
  year?: string,
  runtimeMin?: number
): Promise<{
  sources: Array<{ quality: string; url: string; provider: string; type: string; auth?: any }>;
  subtitles: Array<{ language: string; url: string }>;
  embedUrl?: string | null;
}> {
  resolveDebugLog.length = 0;
  dbg(`resolve: tmdb=${tmdbId} kind=${kind} title="${title || ""}"`);

  // ── PRIMARY: vidlink.pro via Vercel resolver (TMDB-id, zero mismatch) ──
  let vidlinkSubs: Array<{ language: string; url: string }> = [];
  try {
    const vParams = new URLSearchParams({ tmdbId: String(tmdbId), kind, season: String(season), episode: String(episode) });
    const vRes = await fetch(nobarProxyPath(`/vidlink/resolve?${vParams}`), { signal: AbortSignal.timeout(20000), cache: "no-store", cache: "no-store" });
    if (vRes.ok) {
      const vData = await vRes.json();
      vidlinkSubs = (vData.subtitles || []).filter((x: any) => x?.url);
      if (vData.sources?.length) {
        dbg(`vidlink: ${vData.sources.length} bcdnxw sources`);
        return {
          sources: vData.sources.map((s: any) => ({ ...s, url: s.type === "hls" ? nobarProxyPath(s.url) : nobarProxyPath(`/mp4?url=${encodeURIComponent(s.url)}${s.ref ? `&ref=${s.ref}` : ""}`) })),
          subtitles: vidlinkSubs, embedUrl: null,
        };
      }
    }
    dbg("vidlink: empty");
  } catch (e) {
    dbg(`vidlink: error ${String(e).slice(0, 80)}`);
  }

  // ── PRIMARY: mzfi / hakunaymatata via non-CF nobar-proxy (movie + TV) ──
  // Owner directive (2026-12-06): hakunaymatata is the MAIN source. The
  // server resolver handles BOTH movies and series (play/v2 crypto session
  // + X-Vip-Restrict:0 unlock + per-season TV entries) and returns
  // bcdnxw MP4 + cacdn captions. Runs before the browser-direct v1 path,
  // which is origin-gated (SITE_MISMATCH for play/v2, hasResource:false
  // for v1 cross-origin) and movie-only anyway.
  if (title) {
    const mzfiServer = await tryMzfiServer(title, year, kind, season, episode, runtimeMin);
    if (mzfiServer) return mzfiServer;
  }

  // ── mzfi / MovieBox (hakunaymatata) — browser-direct fallback ──
  if (kind === "movie" && title) {
    try {
      const mzfiClient = await getMzfiClient();
      const mzfiMod = await import("./mzfi-client");
      const mzfiResult = await mzfiClient(title, year, kind, season, episode);
      for (const l of mzfiMod.getMzfiDebug()) dbg(`mzfi: ${l}`);
      if (mzfiResult?.sources?.length) {
        dbg(`mzfi: resolved ${mzfiResult.sources.length} sources`);
        return { ...mzfiResult, subtitles: mzfiResult.subtitles || [] };
      }
      dbg("mzfi: no sources");
    } catch (e) {
      dbg(`mzfi: error ${String(e).slice(0, 80)}`);
    }
  }

  // ── lk21 (movie + TV episodes) via Vercel resolver ──
  const lk21 = await tryLk21(title, year, kind, season, episode);
  if (lk21) {
    dbg("lk21: found");
    return vidlinkSubs.length ? { ...lk21, subtitles: vidlinkSubs } : lk21;
  }
  dbg("lk21: empty");
  // No embed fallback — owner rule: direct playback only.
  return { sources: [], subtitles: vidlinkSubs, embedUrl: null };
}

// Try lk21 resolver — returns null if not found or no title provided.
// Only attempts for movies (lk21 series support is incomplete — the
// dramamu.se redirect flow is harder to scrape reliably).
async function tryLk21(
  title?: string,
  year?: string,
  kind: "movie" | "tv" = "movie",
  season: number = 1,
  episode: number = 1
): Promise<null | {
  sources: Array<{ quality: string; url: string; provider: string; type: string; auth?: any }>;
  subtitles: Array<{ language: string; url: string }>;
  embedUrl?: string | null;
}> {
  if (!title) return null;
  const params = new URLSearchParams({
    title, kind, season: String(season), episode: String(episode),
    ...(year ? { year } : {}),
  });
  try {
    const res = await fetch(nobarProxyPath(`/lk21/resolve?${params}`), {
      signal: AbortSignal.timeout(20000), cache: "no-store",
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.sources?.length > 0) {
      console.log("[NOBAR] lk21 resolved:", data.sources[0].provider);
      return { sources: data.sources, subtitles: data.subtitles || [], embedUrl: null };
    }
  } catch (e) {
    console.warn("[NOBAR] lk21 resolve failed:", e);
  }
  return null;
}

export async function fetchMzfiCatalog(): Promise<any> {
  const url = proxyUrl("/mzfi/catalog");
  const res = await fetch(url);
  if (!res.ok) return { trending: [], recommended: [] };
  return res.json();
}

export { isStaticMode };
