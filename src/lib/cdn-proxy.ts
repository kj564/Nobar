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
  if (nobarProxyUrl) return `${nobarProxyUrl}${path}`;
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
  year?: string
): Promise<{
  sources: Array<{ quality: string; url: string; provider: string; type: string; auth?: any }>;
  subtitles: Array<{ language: string; url: string }>;
  embedUrl?: string | null;
}> {
  const result = await resolveStreamInner(tmdbId, kind, season, episode, title, year);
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
  episode: number = 1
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
  });
  try {
    const res = await fetch(nobarProxyPath(`/mzfi/resolve?${params}`), {
      signal: AbortSignal.timeout(25000),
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
      const sources: Array<{ quality: string; url: string; provider: string; type: string }> = [];
      for (const s of data.sources) {
        if (!s?.url) continue;
        sources.push(s);
        if (s.url.includes("bcdnxw.") || s.url.includes("bcdn.")) {
          sources.push({
            quality: s.quality,
            url: nobarProxyPath(`/mp4?url=${encodeURIComponent(s.url)}`),
            provider: `${s.provider} (proxy)`,
            type: s.type,
          });
        }
      }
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
  year?: string
): Promise<{
  sources: Array<{ quality: string; url: string; provider: string; type: string; auth?: any }>;
  subtitles: Array<{ language: string; url: string }>;
  embedUrl?: string | null;
}> {
  resolveDebugLog.length = 0;
  dbg(`resolve: tmdb=${tmdbId} kind=${kind} title="${title || ""}"`);

  // ── PRIMARY: mzfi / hakunaymatata via non-CF nobar-proxy (movie + TV) ──
  // Owner directive (2026-12-06): hakunaymatata is the MAIN source. The
  // server resolver handles BOTH movies and series (play/v2 crypto session
  // + X-Vip-Restrict:0 unlock + per-season TV entries) and returns
  // bcdnxw MP4 + cacdn captions. Runs before the browser-direct v1 path,
  // which is origin-gated (SITE_MISMATCH for play/v2, hasResource:false
  // for v1 cross-origin) and movie-only anyway.
  if (title) {
    const mzfiServer = await tryMzfiServer(title, year, kind, season, episode);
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

  // ── vidlink.pro via cdn-proxy Worker (hakunaymatata, server-side) ──
  // The Worker handles vidlink token mint + lk21 AES decryption + idlix scrape.
  // In static mode (CF Pages / GitHub Pages), NEXT_PUBLIC_CDN_PROXY_URL points
  // to the Worker; in dev, Next.js rewrites forward to localhost:3003.
  //
  // Client-side lk21 (via CORS proxy) is in lk21-client.ts but NOT used here —
  // public CORS proxies are dead (corsproxy.io 401, allorigins/codetabs timeout).
  // The Worker is the only reliable path.
  const params = new URLSearchParams({ kind, season: String(season), episode: String(episode) });
  const url = proxyUrl(`/vidlink/${tmdbId}?${params}`);
  const res = await fetch(url);
  if (!res.ok) {
    // vidlink failed entirely → try lk21 immediately (if we have title/year).
    const lk21 = await tryLk21(title, year, kind);
    if (lk21) return lk21;
    return { sources: [], subtitles: [], embedUrl: null };
  }
  const data = await res.json();

  const hasHls = data.sources?.some((s: any) => s.type === "hls-direct");

  if (hasHls) {
    // HLS available → zero-egress ad-free path (hls.js direct from sacdn).
    dbg("vidlink: HLS ok");
    return data;
  }

  // ── try lk21 (putarin) — also via nobar-proxy when available ──
  const lk21 = await tryLk21(title, year, kind);
  if (lk21) {
    dbg("lk21: found");
    const vidlinkSubs = (data.subtitles || []).filter((s: any) => s?.url);
    if (vidlinkSubs.length > 0) {
      console.log(`[NOBAR] Merged ${vidlinkSubs.length} vidlink subtitles into lk21 source`);
      return { ...lk21, subtitles: vidlinkSubs };
    }
    return lk21;
  }
  dbg("lk21: empty");

  // NOTE (2026-12-06): videonode.de search was REMOVED from the chain.
  // It discovered videonode IDs by scraping lk21.de, but lk21.de redirects
  // to tv13.lk21official.cc which serves a Cloudflare challenge to the
  // Worker — so /videonode/resolve always returns empty. The direct-ID
  // endpoint /videonode/play still exists for manual use.
  // Chain is now: mzfi → vidlink → lk21 → vidlink MP4 (no embed fallback).
  // (mzfi already ran first, above — not repeated here.)

  // ── lk21 didn't have it → try MP4-through-proxy (ad-free) ──
  // vidlink.pro returns MP4 sources on bcdn/bcdnxw.hakunaymatata.com, which
  // blocks browser User-Agent (HTTP 428) AND CF Worker headers (HTTP 427).
  //
  // ── lk21 didn't have it → try MP4 sources ──
  // bcdn. → proxied via CF Worker TCP socket (ad-free)
  // bcdnxw. → played DIRECTLY in browser (no proxy needed! <video> doesn't
  //   require CORS for media playback). CF Worker can't reach bcdnxw (427),
  //   but the browser CAN — bcdnxw blocks CF IPs, not user IPs.
  // bcdn. → Worker /mp4-socket (no UA, TCP socket, 206)
  // bcdnxw. → external bcdnxw-proxy (non-CF IP, adds Referer:mzfi.me, 206)
  //   Set NEXT_PUBLIC_BCDNXW_PROXY_URL env var to your proxy URL.
  //   If not set, bcdnxw falls through to error recovery (next direct source).
  const mp4ProxyPath = isStaticMode ? "/mp4-socket" : "/mp4";
  const bcdnxwProxyUrl = process.env.NEXT_PUBLIC_BCDNXW_PROXY_URL || "";
  const mp4Sources = (data.sources || [])
    .filter((s: any) => s.type === "mp4" && s.url)
    .map((s: any) => {
      if (s.url.includes("bcdnxw.")) {
        if (bcdnxwProxyUrl) {
          // Route through external proxy (non-CF IP, adds Referer:mzfi.me)
          console.log("[NOBAR] bcdnxw MP4 — via external proxy:", s.quality);
          return {
            quality: s.quality,
            url: `${bcdnxwProxyUrl}/?url=${encodeURIComponent(s.url)}`,
            provider: s.provider || "vidlink.pro",
            type: "mp4",
          };
        }
        // No proxy configured — try direct (will likely fail → error recovery)
        console.log("[NOBAR] bcdnxw MP4 — direct (no proxy, may fail):", s.quality);
        return {
          quality: s.quality,
          url: s.url,
          provider: s.provider || "vidlink.pro",
          type: "mp4",
        };
      }
      // bcdn. → proxy via TCP socket (no UA, ad-free)
      return {
        quality: s.quality,
        url: proxyUrl(`${mp4ProxyPath}?url=${encodeURIComponent(s.url)}`),
        provider: s.provider || "vidlink.pro",
        type: "mp4",
      };
    });

  if (mp4Sources.length > 0) {
    return {
      sources: mp4Sources,
      subtitles: data.subtitles || [],
      embedUrl: null,
    };
  }

  // No direct source found. No embed fallback — owner rule: direct playback only.
  // The player shows "Stream not available" for these titles.
  console.log("[NOBAR] No direct sources for this title");
  dbg("no direct sources");
  return { sources: [], subtitles: data.subtitles || [], embedUrl: null };
}

// Try lk21 resolver — returns null if not found or no title provided.
// Only attempts for movies (lk21 series support is incomplete — the
// dramamu.se redirect flow is harder to scrape reliably).
async function tryLk21(
  title?: string,
  year?: string,
  kind: "movie" | "tv" = "movie"
): Promise<null | {
  sources: Array<{ quality: string; url: string; provider: string; type: string; auth?: any }>;
  subtitles: Array<{ language: string; url: string }>;
  embedUrl?: string | null;
}> {
  if (!title || kind !== "movie") return null; // TV support TODO

  // ── Non-CF lk21 resolver (optional) ──
  // NEXT_PUBLIC_LK21_RESOLVER_URL points to a nobar-proxy instance on a
  // non-Cloudflare host (HF Space / Render / Koyeb / VPS). lk21 rate-limits
  // CF Worker IPs, so a non-CF resolver is the reliable primary when set;
  // the Worker stays as fallback. If unset, straight to the Worker.
  const lk21ResolverUrl = process.env.NEXT_PUBLIC_LK21_RESOLVER_URL || "";
  const params = new URLSearchParams({ title, kind, ...(year ? { year } : {}) });

  if (lk21ResolverUrl) {
    try {
      const res = await fetch(`${lk21ResolverUrl}/lk21/resolve?${params}`, {
        signal: AbortSignal.timeout(20000),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.sources?.length > 0) {
          console.log("[NOBAR] lk21 resolved via non-CF resolver:", data.sources[0].provider);
          return { sources: data.sources, subtitles: data.subtitles || [], embedUrl: null };
        }
      }
    } catch (e) {
      console.warn("[NOBAR] non-CF lk21 resolver failed, falling back to Worker:", e);
    }
  }

  try {
    const url = proxyUrl(`/lk21/resolve?${params}`);
    const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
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
