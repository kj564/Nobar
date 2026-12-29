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
  "";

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

// ── vidsrc-su-relay (non-CF Chromium relay) — vidsrc.su TMDB-ID source ──
// vidsrc.su resolves by TMDB ID (zero title mismatch) and serves CORS-open
// HLS (dragonballzfans.xyz reflects any Origin → hls.js plays it direct,
// zero proxy egress). Their API requires a canvas-fingerprint HMAC key that
// only a REAL Chromium can mint (see mini-services/vidsrc-su-relay), so the
// relay runs a persistent headless Chrome and exposes:
//   /resolve?tmdb={id}&kind=movie|tv&season=&episode=
//     → { sources: [{quality, url, provider, type:"hls", server}], subtitles: [] }
// Dev (non-static) goes through the gateway with XTransformPort=3006.
// Static deploys point NEXT_PUBLIC_VIDSRC_SU_RELAY_URL at a VPS instance
// (same host family as nobar-proxy — Chromium can't run on CF Workers).
const VSU_RELAY_PORT = "3006";
const vsuRelayUrl = process.env.NEXT_PUBLIC_VIDSRC_SU_RELAY_URL || "";

function suRelayPath(path: string): string {
  if (vsuRelayUrl) return `${vsuRelayUrl}${path}`;
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}XTransformPort=${VSU_RELAY_PORT}`;
}

function hasSuRelay(): boolean {
  return !!vsuRelayUrl || !isStaticMode;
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
  runtime?: number
): Promise<{
  sources: Array<{ quality: string; url: string; provider: string; type: string; auth?: any }>;
  subtitles: Array<{ language: string; url: string }>;
  embedUrl?: string | null;
}> {
  const result = await resolveStreamInner(tmdbId, kind, season, episode, title, year, runtime);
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
  runtime?: number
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
    // Expected duration in minutes — lets the proxy reject same-title
    // different-film candidates (year/duration disagreement) pre-play.
    ...(runtime && runtime > 0 ? { runtime: String(runtime) } : {}),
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

// ── vidlink.pro — PRIMARY source (TMDB-ID based = zero mismatch) ──
// 2026-12-19 breakthrough: vidlink resolves by TMDB ID directly (no title
// scraping → no same-title-different-film mismatches, the #1 complaint).
// The cdn-proxy (port 3003) mints the sodium token and now ALSO handles
// the new Edge-Cache-Cookie HLS auth scheme server-side:
//   /vidlink/{id} → { sources: [{ type:"hls", url:"/hls/manifest?…" } | mp4], subtitles }
//   /hls/manifest → m3u8 with segments rewritten to /hls/segment?…
//   /hls/segment  → .ts with Cookie injected (browser can't set Cookie)
// MP4 sources come back only from alive hosts (bcdn/bcdnxw.hakunaymatata)
// — dead hosts (fzmovies/googotv) are filtered server-side.
async function tryVidlink(
  tmdbId: number,
  kind: "movie" | "tv" = "movie",
  season: number = 1,
  episode: number = 1
): Promise<null | {
  sources: Array<{ quality: string; url: string; provider: string; type: string; auth?: any }>;
  subtitles: Array<{ language: string; url: string }>;
  embedUrl?: string | null;
}> {
  const params = new URLSearchParams({ kind, season: String(season), episode: String(episode) });
  const url = proxyUrl(`/vidlink/${tmdbId}?${params}`);
  let data: any;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(25000) });
    if (!res.ok) {
      dbg(`vidlink: HTTP ${res.status}`);
      return null;
    }
    data = await res.json();
  } catch (e: any) {
    dbg(`vidlink: error ${String(e?.message || e).slice(0, 80)}`);
    return null;
  }

  // Absolutize relative proxy paths returned by the cdn-proxy
  // (/hls/manifest, /hls/segment) so they route through the gateway/Worker.
  let sources: Array<{ quality: string; url: string; provider: string; type: string; auth?: any }> = (
    data.sources || []
  ).map((s: any) =>
    s?.url?.startsWith("/") ? { ...s, url: proxyUrl(s.url) } : s
  );

  // REA 2026-12-28: vidlink's "primary" catalog also serves MP4 qualities
  // on ailok.pe (cors-allowed, direct playback) for titles mzfi gives
  // promo-only — but CF egress gets NO ailok qualities, so the Worker
  // returns sources:[] for e.g. Spider-Verse while Vercel egress gets the
  // file. When the Worker is empty, ask the Vercel resolver instead.
  if (sources.length === 0 && hasNobarProxy()) {
    try {
      const vParams = new URLSearchParams({
        tmdbId: String(tmdbId), kind, season: String(season), episode: String(episode),
      });
      const vRes = await fetch(nobarProxyPath(`/vidlink/resolve?${vParams}`), {
        signal: AbortSignal.timeout(20000),
      });
      if (vRes.ok) {
        const vData = await vRes.json();
        const vSources = (vData.sources || []).map((s: any) =>
          s?.url?.startsWith("/") ? { ...s, url: nobarProxyPath(s.url) } : s
        );
        if (vSources.length > 0) {
          dbg(`vidlink: Worker empty, Vercel resolver gave ${vSources.length} sources`);
          sources = vSources;
          if ((vData.subtitles || []).length > 0) {
            data = { ...data, subtitles: vData.subtitles.map((s: any) =>
              s?.url?.startsWith("/") ? { ...s, url: nobarProxyPath(s.url) } : s) };
          }
        }
      }
    } catch (e: any) {
      dbg(`vidlink: Vercel resolver fallback error ${String(e?.message || e).slice(0, 80)}`);
    }
  }

  const hasHls = sources.some((s: any) => s.type === "hls" || s.type === "hls-direct");
  if (hasHls) {
    // HLS available → ad-free path via cdn-proxy cookie injection.
    dbg(`vidlink: HLS ok (${sources.length} sources incl. mp4 fallbacks)`);
    return { sources, subtitles: data.subtitles || [], embedUrl: null };
  }

  // No HLS → wrap the remaining MP4s (bcdn → TCP-socket proxy, bcdnxw →
  // direct/external proxy — browser <video> doesn't need CORS for media).
  const bcdnxwProxyUrl = process.env.NEXT_PUBLIC_BCDNXW_PROXY_URL || "";
  const mp4ProxyPath = isStaticMode ? "/mp4-socket" : "/mp4";
  const mp4Sources = sources
    .filter((s: any) => s.type === "mp4" && s.url)
    .map((s: any) => {
      if (s.url.includes("bcdnxw.") || s.url.includes("ailok.pe")) {
        // ailok.pe: cors-allowed direct file (REA 2026-12-28) — never route
        // through the CF Worker proxy, CF egress can't reach that catalog.
        if (bcdnxwProxyUrl && s.url.includes("bcdnxw.")) {
          return {
            quality: s.quality,
            url: `${bcdnxwProxyUrl}/?url=${encodeURIComponent(s.url)}`,
            provider: s.provider || "vidlink.pro",
            type: "mp4",
          };
        }
        return { quality: s.quality, url: s.url, provider: s.provider || "vidlink.pro", type: "mp4" };
      }
      // bcdn. → proxy (no UA, TCP socket, ad-free)
      return {
        quality: s.quality,
        url: proxyUrl(`${mp4ProxyPath}?url=${encodeURIComponent(s.url)}`),
        provider: s.provider || "vidlink.pro",
        type: "mp4",
      };
    });

  if (mp4Sources.length > 0) {
    dbg(`vidlink: ${mp4Sources.length} MP4 sources`);
    return { sources: mp4Sources, subtitles: data.subtitles || [], embedUrl: null };
  }

  dbg("vidlink: no usable sources");
  return null;
}

// ── vidsrc.su — TMDB-ID source via the Chromium relay ──
// Second ID-based provider (after vidlink). Returns CORS-open HLS from the
// dragonballzfans CDN family — played direct by hls.js, no proxying. Each
// vidsrc.su "server" (alpha/delta/charlie/...) becomes one player source, so
// the player's error-recovery can hop between them on failure.
async function tryVidsrcSu(
  tmdbId: number,
  kind: "movie" | "tv" = "movie",
  season: number = 1,
  episode: number = 1
): Promise<null | {
  sources: Array<{ quality: string; url: string; provider: string; type: string; auth?: any }>;
  subtitles: Array<{ language: string; url: string }>;
  embedUrl?: string | null;
}> {
  if (!hasSuRelay()) return null;
  const params = new URLSearchParams({
    tmdb: String(tmdbId),
    kind,
    season: String(season),
    episode: String(episode),
  });
  try {
    const res = await fetch(suRelayPath(`/resolve?${params}`), {
      signal: AbortSignal.timeout(50000), // relay spins Chrome + wasm on cold start
    });
    if (!res.ok) {
      dbg(`vidsrc-su: HTTP ${res.status}`);
      return null;
    }
    const data = await res.json();
    const sources = (data.sources || []).filter((s: any) => s?.url && /^https?:\/\//.test(s.url));
    if (sources.length > 0) {
      console.log(
        `[NOBAR] vidsrc.su resolved ${sources.length} source(s): ${sources.map((s: any) => s.provider).join(", ")}`
      );
      dbg(`vidsrc-su: ${sources.length} sources (${sources.map((s: any) => s.provider).join(",")})`);
      return { sources, subtitles: data.subtitles || [], embedUrl: null };
    }
    if (data.error) dbg(`vidsrc-su: ${String(data.error).slice(0, 100)}`);
    return null;
  } catch (e: any) {
    dbg(`vidsrc-su: error ${String(e?.message || e).slice(0, 80)}`);
    return null;
  }
}

// ── 2embed.cc — ID-based movie source via cdn-proxy (/2embed/{id}) ──
// Third ID-based provider (vidlink → vidsrc.su → 2embed). Resolves TMDB →
// IMDB → 2embed's swish file id → 2vcdn.skin packed config → premilkyway
// HLS + exact file duration. The proxy rejects same-title wrong-film
// candidates via the duration gate (>25% off TMDB runtime). Movies only —
// 2embed TV embeds expose no swish server (vidcore only, unreversed).
// NOTE: the premilkyway CDN 403'd our datacenter egress during testing
// (pool-level block); playback from residential users is unverified. The
// raw + proxied source pair lets the player's error recovery move on if
// it fails, same as the mzfi source pair.
async function try2embed(
  tmdbId: number,
  kind: "movie" | "tv" = "movie",
  season: number = 1,
  episode: number = 1,
  runtime?: number
): Promise<null | {
  sources: Array<{ quality: string; url: string; provider: string; type: string; auth?: any }>;
  subtitles: Array<{ language: string; url: string }>;
  embedUrl?: string | null;
}> {
  const params = new URLSearchParams({
    kind,
    season: String(season),
    episode: String(episode),
    ...(runtime && runtime > 0 ? { runtime: String(runtime) } : {}),
  });
  try {
    const res = await fetch(proxyUrl(`/2embed/${tmdbId}?${params}`), {
      signal: AbortSignal.timeout(45000), // TMDB lookup + 2embed + 2vcdn + unpack
    });
    if (!res.ok) {
      dbg(`2embed: HTTP ${res.status}`);
      return null;
    }
    const data = await res.json();
    const sources = (data.sources || []).map((s: any) =>
      s?.url?.startsWith("/") ? { ...s, url: proxyUrl(s.url) } : s
    );
    if (sources.length > 0) {
      console.log(
        `[NOBAR] 2embed resolved ${sources.length} source(s)${data.duration ? ` (file ${Math.round(data.duration / 60)}m)` : ""}`
      );
      dbg(`2embed: ${sources.length} sources, duration=${data.duration || "?"}s`);
      return { sources, subtitles: data.subtitles || [], embedUrl: null };
    }
    if (data.error) dbg(`2embed: ${String(data.error).slice(0, 100)}`);
    return null;
  } catch (e: any) {
    dbg(`2embed: error ${String(e?.message || e).slice(0, 80)}`);
    return null;
  }
}

async function resolveStreamInner(
  tmdbId: number,
  kind: "movie" | "tv" = "movie",
  season: number = 1,
  episode: number = 1,
  title?: string,
  year?: string,
  runtime?: number
): Promise<{
  sources: Array<{ quality: string; url: string; provider: string; type: string; auth?: any }>;
  subtitles: Array<{ language: string; url: string }>;
  embedUrl?: string | null;
}> {
  resolveDebugLog.length = 0;
  dbg(`resolve: tmdb=${tmdbId} kind=${kind} title="${title || ""}"${runtime ? ` runtime=${runtime}m` : ""}`);

  // ── PRIMARY: vidlink.pro via cdn-proxy (movie + TV) ──
  // Owner directive (2026-12-19): vidlink first — it resolves by TMDB ID
  // (zero mismatch, the #1 complaint) and serves the same hakunaymatata
  // CDN family (bcdn/sacdn) that mzfi used, but without title scraping.
  // If vidlink has nothing for this ID (no playlist + dead MP4 hosts only),
  // fall through to the vidsrc.su ID-based resolver, then the title-based
  // mzfi resolver.
  const vidlinkFirst = await tryVidlink(tmdbId, kind, season, episode);
  if (vidlinkFirst) return vidlinkFirst;

  // ── SECONDARY: vidsrc.su via Chromium relay (movie + TV) ──
  // Also resolves by TMDB ID (zero mismatch). CORS-open HLS — played direct.
  // Runs BEFORE the title-based fallbacks: ID-based > title-based.
  const vidsrcSu = await tryVidsrcSu(tmdbId, kind, season, episode);
  if (vidsrcSu) return vidsrcSu;

  // ── TERTIARY: 2embed (swish → 2vcdn → premilkyway) via cdn-proxy ──
  // ID-based (TMDB → IMDB → swish), movies only, with a server-side
  // duration gate against same-title wrong-film matches. Fresh 36h HLS
  // token per resolve; raw + proxied source pair for error recovery.
  if (kind === "movie") {
    const twoEmbed = await try2embed(tmdbId, kind, season, episode, runtime);
    if (twoEmbed) return twoEmbed;
  }

  // ── FALLBACK: mzfi / hakunaymatata via non-CF nobar-proxy (movie + TV) ──
  // Title-based resolver (play/v2 crypto session + X-Vip-Restrict:0 unlock).
  // Kept as fallback for titles vidlink doesn't cover; runs before the
  // browser-direct v1 path, which is origin-gated (SITE_MISMATCH for
  // play/v2, hasResource:false for v1 cross-origin) and movie-only anyway.
  if (title) {
    const mzfiServer = await tryMzfiServer(title, year, kind, season, episode, runtime);
    if (mzfiServer) return mzfiServer;
  }

  // ── mzfi / MovieBox (hakunaymatata) — browser-direct fallback (movie only) ──
  if (kind === "movie" && title) {
    try {
      const mzfiClient = await getMzfiClient();
      const mzfiMod = await import("./mzfi-client");
      const mzfiResult = await mzfiClient(title, year, kind, season, episode, runtime);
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

  // ── vidlink secondary attempt already ran as PRIMARY above — skip. ──
  // (kept here as a no-op marker so the chain comment stays accurate:
  //  vidlink → mzfi → browser-direct mzfi → lk21 → error recovery)

  // ── try lk21 (putarin) — also via nobar-proxy when available ──
  const lk21 = await tryLk21(title, year, kind);
  if (lk21) {
    dbg("lk21: found");
    return lk21;
  }
  dbg("lk21: empty");

  // ── StreamHG (198.252.105.159) — after lk21, movies only ──
  // Owner directive 2026-12-29. Title-based wp-json catalog; the HLS
  // token is egress-bound so the Vercel resolver proxies manifest +
  // segments (burns Fast Origin Transfer — hence last in the chain).
  const streamhg = await tryStreamhg(title, year, kind);
  if (streamhg) {
    dbg("streamhg: found");
    return streamhg;
  }
  dbg("streamhg: empty");

  // NOTE (2026-12-06): videonode.de search was REMOVED from the chain.
  // It discovered videonode IDs by scraping lk21.de, but lk21.de redirects
  // to tv13.lk21official.cc which serves a Cloudflare challenge to the
  // Worker — so /videonode/resolve always returns empty. The direct-ID
  // endpoint /videonode/play still exists for manual use.
  // Chain is now: vidlink (primary, ID-based) → vidsrc.su relay (ID-based)
  // → 2embed/premilkyway (ID-based, movies) → mzfi (title fallback) →
  // browser-direct mzfi → lk21 → streamhg (proxied HLS, movies) →
  // vidlink.pro embed fallback (in the player).

  // No direct source found. Owner directive update: the PLAYER now auto-falls
  // back to the vidlink.pro PUBLIC EMBED (TMDB-ID based, own multi-server
  // list) when this chain yields nothing playable — see NativePlayer.tsx.
  // The embed does not depend on any of our proxies, so it still works here.
  console.log("[NOBAR] No direct sources — player falls back to vidlink.pro embed");
  dbg("no direct sources → vidlink.pro embed fallback");
  return { sources: [], subtitles: [], embedUrl: null };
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

// Try StreamHG resolver on the non-CF nobar-proxy — movies only, and
// only when the proxy exists (the HLS token is bound to its egress, so
// there is no browser-direct or Worker path for this source).
async function tryStreamhg(
  title?: string,
  year?: string,
  kind: "movie" | "tv" = "movie"
): Promise<null | {
  sources: Array<{ quality: string; url: string; provider: string; type: string; auth?: any }>;
  subtitles: Array<{ language: string; url: string }>;
  embedUrl?: string | null;
}> {
  if (!title || kind !== "movie" || !hasNobarProxy()) return null;
  const params = new URLSearchParams({ title, ...(year ? { year } : {}) });
  try {
    const res = await fetch(nobarProxyPath(`/streamhg/resolve?${params}`), {
      signal: AbortSignal.timeout(45000), // wp-json + page + embed + master + variant
    });
    if (!res.ok) {
      dbg(`streamhg: HTTP ${res.status}`);
      return null;
    }
    const data = await res.json();
    if (data.sources?.length > 0) {
      const sources = data.sources.map((src: any) =>
        src?.url?.startsWith("/") ? { ...src, url: nobarProxyPath(src.url) } : src
      );
      console.log("[NOBAR] streamhg resolved:", sources[0].provider);
      return { sources, subtitles: data.subtitles || [], embedUrl: null };
    }
    if (data.notes?.length) dbg(`streamhg: ${String(data.notes[data.notes.length - 1]).slice(0, 100)}`);
  } catch (e) {
    dbg(`streamhg: error ${String(e).slice(0, 80)}`);
    console.warn("[NOBAR] streamhg resolve failed:", e);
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
