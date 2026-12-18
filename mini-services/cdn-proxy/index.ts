// ─────────────────────────────────────────────────────────────────────
// Nobar CDN Proxy — Cloudflare Worker / Bun mini-service
//
// TINY API proxy for GitHub Pages deployment. Only proxies small JSON
// responses (~8KB per movie) — NEVER video segments. All video data
// goes directly from CDN to browser (zero proxy egress).
//
// Endpoints:
//   GET  /vidlink/{tmdbId}?kind=movie&season=1&episode=1
//     → mints sodium token, calls vidlink.pro API, returns stream JSON
//   GET  /idlix/{slug}
//     → fetches idlix.tv page (direct IP), extracts vidhide embed URL
//   GET  /mzfi/catalog
//     → fetches mzfi trending + recommend (Cookie auth)
//
// Deploy options:
//   - Cloudflare Worker: wrangler deploy (free 100k req/day)
//   - Bun: bun run dev (self-hosted, any port)
// ─────────────────────────────────────────────────────────────────────

// Sodium replaced with tweetnacl (pure JS, Cloudflare Workers compatible)
import { mintVidlinkToken } from "./token-minter";
import { unzipSync } from "fflate";

// ─── SubDL fallback (PRIMARY subtitle source — FREE) ─────────────────
// Free tier: 2,000 searches/day + 50 downloads/day, one API key, no login
// (vs OpenSubtitles free: 5 downloads/day + login required for download).
// Search by TMDB id; download raw files via unpack=1 (or unzip the .zip
// fallback). Secret: SUBDL_API_KEY (wrangler secret put, never in repo).
// Edge cache exists only on Cloudflare Workers. In Bun dev there is no
// `caches` global, so fall back to a no-op cache instead of crashing.
function edgeCache(): any {
  const c = (globalThis as any).caches;
  if (c?.default) return c.default;
  return { match: async () => undefined, put: async () => {} };
}

const SUBDL_API = "https://api.subdl.com/api/v1";
const SUBDL_DL = "https://dl.subdl.com";

// Fetch a subtitle file URL → VTT text. Handles plain SRT/VTT and ZIP
// archives (SubDL serves packs as .zip). The API key is attached
// server-side for dl.subdl.com URLs (authenticated download = account
// quota, not the anonymous 300/day/IP limit).
// Strip any api_key embedded in a URL (SubDL returns authenticated download
// links with the key attached). The key must NEVER reach the client: the
// Worker re-attaches it server-side from the secret on every download.
function stripApiKey(u: string): string {
  return u.replace(/([?&])api_key=[^&]*/g, "$1").replace(/[?&]$/, "").replace("?&", "?");
}

async function fetchSubtitleVttText(rawUrl: string, apiKey?: string): Promise<string | null> {
  try {
    const clean = stripApiKey(rawUrl);
    let u = clean.startsWith("http") ? clean : SUBDL_DL + clean;
    if (apiKey && u.includes("dl.subdl.com")) {
      u += (u.includes("?") ? "&" : "?") + "api_key=" + encodeURIComponent(apiKey);
    }
    const res = await fetch(u, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    const buf = new Uint8Array(await res.arrayBuffer());
    // ZIP magic bytes: PK\x03\x04
    if (buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
      const files = unzipSync(buf);
      const names = Object.keys(files).sort();
      const pick = names.find((n) => /\.srt$/i.test(n)) || names.find((n) => /\.vtt$/i.test(n)) || names[0];
      if (!pick) return null;
      return srtToVtt(new TextDecoder().decode(files[pick]));
    }
    return srtToVtt(new TextDecoder().decode(buf));
  } catch {
    return null;
  }
}

// Search SubDL for id/en subtitles. Returns [{language: 'id'|'en', url}]
// where url is the raw download URL (unpack file preferred, else pack url).
async function subdlSearch(tmdbId: string, type: string, season: string, episode: string, env?: any): Promise<Array<{ language: string; url: string }>> {
  const apiKey = osSecret("SUBDL_API_KEY", env);
  if (!apiKey) return [];
  try {
    const q = new URLSearchParams({
      api_key: apiKey,
      tmdb_id: tmdbId,
      type: type === "tv" ? "tv" : "movie",
      languages: "ID,EN",
      subs_per_page: "30",
      unpack: "1",
    });
    if (type === "tv") {
      q.set("season_number", season);
      q.set("episode_number", episode);
    }
    const res = await fetch(`${SUBDL_API}/subtitles?${q}`, {
      headers: { Accept: "application/json", "User-Agent": "Nobar" },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return [];
    const data: any = await res.json();
    if (!data.status) return [];
    const subs: any[] = data.subtitles || [];
    const out: Array<{ language: string; url: string }> = [];
    const seen = new Set<string>();
    for (const s of subs) {
      const candidates: Array<{ lang: string; url: string; season?: number; episode?: number }> = [];
      for (const f of s.unpack_files || []) {
        candidates.push({ lang: String(f.language || "").toLowerCase(), url: stripApiKey(f.url), season: f.season, episode: f.episode });
      }
      if (candidates.length === 0 && s.url) {
        candidates.push({ lang: String(s.language || "").toLowerCase(), url: stripApiKey(s.url) });
      }
      for (const c of candidates) {
        const lang = c.lang === "id" || c.lang === "indonesian" ? "id" : c.lang === "en" || c.lang === "english" ? "en" : "";
        if (!lang || seen.has(lang)) continue;
        if (type === "tv" && c.season != null && c.episode != null) {
          if (Number(c.season) !== Number(season) || Number(c.episode) !== Number(episode)) continue;
        }
        seen.add(lang);
        out.push({ language: lang, url: c.url });
        if (out.length === 2) break;
      }
      if (out.length === 2) break;
    }
    return out;
  } catch {
    return [];
  }
}

// ─── vidlink.pro token mint (pure sodium, <1ms) ────────────────────
const VIDLINK_KEY_HEX =
  "c75136c5668bbfe65a7ecad431a745db68b5f381555b38d8f6c699449cf11fcd";
const FUTURE_OFFSET = 5; // seconds

// Old mintVidlinkToken removed — use token-minter.ts

// ─── vidlink.pro API call ─────────────────────────────────────────
async function resolveVidlink(
  tmdbId: number,
  kind: "movie" | "tv",
  season: number,
  episode: number
): Promise<any> {
  const token = await mintVidlinkToken(tmdbId);
  const apiPath =
    kind === "tv"
      ? `/api/b/tv/${token}/${season}/${episode}`
      : `/api/b/movie/${token}`;
  const apiUrl = `https://vidlink.pro${apiPath}?multiLang=1`;
  const referer =
    kind === "tv"
      ? `https://vidlink.pro/tv/${tmdbId}/${season}/${episode}`
      : `https://vidlink.pro/movie/${tmdbId}`;

  const res = await fetch(apiUrl, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
      Accept: "application/json",
      Referer: referer,
      "X-Playback-Environment": "hls",
    },
  });
  const text = await res.text();
  if (text === "null" || text.length < 10) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ─── CloudFront cookie → URL query conversion ────────────────────
function extractCloudFrontAuth(cookie: string) {
  const policy = (cookie.match(/CloudFront-Policy=([^;]+)/) || [])[1];
  const signature = (cookie.match(/CloudFront-Signature=([^;]+)/) || [])[1];
  const keyPairId = (cookie.match(/CloudFront-Key-Pair-Id=([^;]+)/) || [])[1];
  if (!policy || !signature || !keyPairId) return null;
  return { policy, signature, keyPairId };
}

function buildSignedUrl(baseUrl: string, auth: any): string {
  const sep = baseUrl.includes("?") ? "&" : "?";
  return `${baseUrl}${sep}Policy=${auth.policy}&Signature=${auth.signature}&Key-Pair-Id=${auth.keyPairId}`;
}

// ─── Idlix resolver (direct IP, no CF) ────────────────────────────
const IDLIX_BASE = "http://178.62.87.194";
const IDLIX_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36";

function buildSlug(title: string, year: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[''`]/g, "")
    .replace(/[:;,\(\)\.\!\?]/g, " ")
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug}-${year}`;
}

async function resolveIdlix(slug: string): Promise<string | null> {
  try {
    const res = await fetch(`${IDLIX_BASE}/${slug}/`, {
      headers: { "User-Agent": IDLIX_UA, Accept: "text/html" },
      redirect: "follow",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    if (html.includes("Laman tidak ditemukan")) return null;
    const m = html.match(
      /<iframe[^>]+src="(https:\/\/vidhide\.org\/embed\/[a-z0-9]+)"/i
    );
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

// ─── mzfi catalog (Cookie auth) ───────────────────────────────────
const MZFI_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
  Accept: "application/json",
  Origin: "https://mzfi.me",
  Referer: "https://mzfi.me/",
};

async function getMzfiToken(): Promise<string | null> {
  // NOTE (2026-12-06): mzfi.me 429s Cloudflare Worker IPs (CF→CF detection,
  // verified via /test-mzfi: HTTP 429, no token). h5-api.aoneroom.com serves
  // the same API and does NOT 429 the Worker (same host /mzfi-play uses).
  const r = await fetch("https://h5-api.aoneroom.com/wefeed-h5api-bff/home?page=1", {
    headers: MZFI_HEADERS,
  });
  // Try set-cookie first
  const setCookie = r.headers.get("set-cookie") || "";
  const m1 = setCookie.match(/token=([^;]+)/);
  if (m1) return m1[1].replace(/%22/g, "").replace(/^"|"$/g, "");
  // Fallback: extract from x-user header (mzfi sends token here too)
  const xUser = r.headers.get("x-user") || "";
  const m2 = xUser.match(/"token"\s*:\s*"([^"]+)"/);
  if (m2) return m2[1];
  return null;
}

// ─── HTTP server (Bun) / Worker entry ─────────────────────────────

// ─── cloudflare:sockets (raw TCP) — bypasses Cf-Worker header injection ──
// CF Workers' fetch() auto-adds Cf-Worker/Cdn-Loop/Cf-Ew-Via headers that
// bcdn.hakunaymatata.com detects → HTTP 427. But connect() opens a raw TLS
// socket — we control ALL headers manually. No CF headers sent.
// This lets us proxy MP4 bytes WITHOUT Deno Deploy/Vercel/external host.
//
// Only import in Cloudflare Workers (not Bun dev). Bun doesn't have this module.
let socketConnect: any = null;
try {
  if (typeof (globalThis as any).Bun === "undefined") {
    socketConnect = (await import("cloudflare:sockets")).connect;
  }
} catch {
  // Bun dev mode or module not available — /mp4-socket route will 502.
}

const PORT = 3003;

// ─── OpenSubtitles fallback ──────────────────────────────────────────
// Supplies Indonesian + English subtitles when vidlink's captions lack
// them (e.g. The Substance has only Hindi). Secrets via `wrangler secret
// put` (never in repo): OPENSUBTITLES_API_KEY, OPENSUBTITLES_USERNAME,
// OPENSUBTITLES_PASSWORD. Download needs login (API key alone only
// searches). Free tier is thin (5 downloads/day) — every downloaded file
// is cached at the CF edge for 24h, so each title costs at most
// 1 download/day. Without secrets configured, /subtitles returns [] and
// the client is unaffected.
const OS_API = "https://api.opensubtitles.com/api/v1";
let osToken: string | null = null;
let osTokenExp = 0;

function osSecret(name: string, env?: any): string {
  return (env && env[name]) || (globalThis as any).process?.env?.[name] || "";
}

function srtToVtt(text: string): string {
  if (text.startsWith("WEBVTT")) return text;
  return "WEBVTT\n\n" + text.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
}

async function osLogin(env?: any): Promise<string | null> {
  const now = Date.now();
  if (osToken && now < osTokenExp) return osToken;
  const username = osSecret("OPENSUBTITLES_USERNAME", env);
  const password = osSecret("OPENSUBTITLES_PASSWORD", env);
  const apiKey = osSecret("OPENSUBTITLES_API_KEY", env);
  if (!username || !password || !apiKey) return null;
  try {
    const res = await fetch(`${OS_API}/login`, {
      method: "POST",
      headers: { "Api-Key": apiKey, "Content-Type": "application/json", "User-Agent": "Nobar" },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const data: any = await res.json();
    osToken = data.token || null;
    osTokenExp = now + 23 * 3600 * 1000; // token valid 24h; refresh an hour early
    return osToken;
  } catch {
    return null;
  }
}

// Download one OpenSubtitles file by file_id → VTT text (or null).
async function osDownloadVtt(fileId: number, env?: any): Promise<string | null> {
  const apiKey = osSecret("OPENSUBTITLES_API_KEY", env);
  const token = await osLogin(env);
  if (!apiKey || !token) return null;
  try {
    const dlRes = await fetch(`${OS_API}/download`, {
      method: "POST",
      headers: { "Api-Key": apiKey, Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": "Nobar" },
      body: JSON.stringify({ file_id: fileId }),
      signal: AbortSignal.timeout(12000),
    });
    if (!dlRes.ok) return null;
    const dlData: any = await dlRes.json();
    if (!dlData.link) return null;
    const fileRes = await fetch(dlData.link, { signal: AbortSignal.timeout(15000) });
    if (!fileRes.ok) return null;
    return srtToVtt(await fileRes.text());
  } catch {
    return null;
  }
}

export async function handleRequest(req: Request, env?: any): Promise<Response> {
  try {
    return await handleRequestInner(req, env);
  } catch (e: any) {
    return new Response(JSON.stringify({ error: e.message, stack: e.stack?.slice(0, 500) }), {
      status: 500,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
    });
  }
}

async function handleRequestInner(req: Request, env?: any): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  // GET /vidlink/{tmdbId}?kind=movie&season=1&episode=1
  const vidlinkMatch = path.match(/^\/vidlink\/(\d+)$/);
  if (vidlinkMatch) {
    const tmdbId = Number(vidlinkMatch[1]);
    const kind = (url.searchParams.get("kind") || "movie") as "movie" | "tv";
    const season = Number(url.searchParams.get("season")) || 1;
    const episode = Number(url.searchParams.get("episode")) || 1;

    // ── Cache vidlink resolve at CF edge (10 min) ──
    // vidlink tokens are valid for 5s (mint) → 6h (JWT ws field). The stream
    // URLs themselves expire after ~30 min (sign+t). Caching for 10 min is
    // safe and drops vidlink API calls by ~99% for popular movies.
    const cacheKey = `vidlink:v2:${kind}:${tmdbId}:${season}:${episode}`;
    const cache = edgeCache();
    const cacheReq = new Request(`https://nobar-cdn-proxy.internal/${cacheKey}`);
    const cached = await cache.match(cacheReq);
    if (cached) {
      const data = await cached.json();
      return Response.json({ ...data, cached: true }, { headers: corsHeaders });
    }

    const vlJson = await resolveVidlink(tmdbId, kind, season, episode);
    if (!vlJson?.stream) {
      return Response.json({ sources: [], subtitles: [] }, { headers: corsHeaders });
    }

    // Build response: hls-direct if HLS + CloudFront cookie, else MP4 proxy
    const sources: any[] = [];
    const playlist = vlJson.stream.playlist;
    const cookie = vlJson.stream.playlistHeaders?.Cookie;

    if (playlist && cookie) {
      const auth = extractCloudFrontAuth(cookie);
      if (auth) {
        sources.push({
          quality: "Auto",
          url: buildSignedUrl(playlist, auth),
          provider: "vidlink.pro",
          type: "hls-direct",
          auth,
        });
      }
    }

    // MP4 fallback (will need /api/proxy — not available on GitHub Pages)
    for (const [q, d] of Object.entries(vlJson.stream.qualities || {})) {
      const qData = d as any;
      if (qData?.url && qData?.type === "mp4") {
        sources.push({
          quality: `${q}p`,
          url: qData.url, // direct CDN URL (bcdn — UA anti-bot, may fail in browser)
          provider: "vidlink.pro",
          type: "mp4",
        });
      }
    }

    // Subtitles: direct CDN URLs (cacdn is CORS-open)
    const subtitles = (vlJson.stream.captions || []).map((c: any) => ({
      language: c.language || "Unknown",
      url: c.url,
    }));

    const responseData = { sources, subtitles };

    // Store in CF edge cache (3 min TTL — URL expiry is ~30min, keep margin).
    // Was 10 min but some bcdnxw URLs expired before cache TTL ended.
    // Fire-and-forget — don't block the response.
    if (sources.length > 0) {
      const cacheRes = new Response(JSON.stringify(responseData), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=180", // 3 min
        },
      });
      cache.put(cacheReq, cacheRes.clone()).catch(() => {});
    }

    return Response.json(responseData, { headers: corsHeaders });
  }

  // GET /idlix/{slug}
  const idlixMatch = path.match(/^\/idlix\/(.+)$/);
  if (idlixMatch) {
    const slug = idlixMatch[1];
    const embedUrl = await resolveIdlix(slug);
    return Response.json(
      { embedUrl, slug, status: embedUrl ? "found" : "not_found" },
      { headers: corsHeaders }
    );
  }

  // GET /mzfi/catalog
  if (path === "/mzfi/catalog") {
    const token = await getMzfiToken();
    if (!token) {
      return Response.json({ error: "token failed" }, { status: 502, headers: corsHeaders });
    }
    const [trendingRes, recommendRes] = await Promise.all([
      fetch("https://h5-api.aoneroom.com/wefeed-h5api-bff/subject/trending", {
        headers: { ...MZFI_HEADERS, Cookie: `token=${token}` },
      }),
      fetch("https://h5-api.aoneroom.com/wefeed-h5api-bff/subject/recommend", {
        headers: { ...MZFI_HEADERS, Cookie: `token=${token}` },
      }),
    ]);
    const trending = await trendingRes.json();
    const recommend = await recommendRes.json();
    return Response.json(
      {
        trending: (trending?.data?.subjectList || []).map((s: any) => ({
          subjectId: s.subjectId,
          title: s.title,
          year: (s.releaseDate || "").slice(0, 4),
          genre: s.genre,
          imdbRating: s.imdbRatingValue,
          posterUrl: s.cover?.url,
          subjectType: s.subjectType,
        })),
        recommended: (recommend?.data?.movieItems || []).map((s: any) => ({
          subjectId: s.id,
          title: s.name,
          year: (s.tag || "").slice(0, 4),
          genre: "",
          imdbRating: "",
          posterUrl: s.cover,
          subjectType: 1,
        })),
      },
      { headers: corsHeaders }
    );
  }

  // ─── Subtitle proxy + SRT→VTT converter ──────────────────────────────
  // GET /subtitle?url={encoded_srt_or_vtt_url}
  // Fetches the subtitle file from cacdn.hakunaymatata.com (CORS-open but
  // returns .srt which browsers reject for <track>). Converts SRT → WebVTT:
  //   - Prepends "WEBVTT\n\n" header
  //   - Converts timestamps: 00:00:01,000 → 00:00:01.000 (comma → period)
  // Returns with Content-Type: text/vtt + CORS headers.
  if (path === "/subtitle" || path === "/subtitle/") {
    const targetUrl = url.searchParams.get("url");
    if (!targetUrl) {
      return Response.json({ error: "url parameter required" }, { status: 400, headers: corsHeaders });
    }

    // ── Cache subtitle VTT at CF edge (24h) ──
    // Subtitles are static (don't change), and each is 50-200KB. Without
    // caching, every page load re-fetches from cacdn → adds latency + load
    // on cacdn. With CF edge cache, the second viewer gets instant VTT.
    const cacheKey = `subtitle:${targetUrl}`;
    const cache = edgeCache();
    const cacheReq = new Request(`https://nobar-cdn-proxy.internal/${cacheKey}`);
    const cached = await cache.match(cacheReq);
    if (cached) {
      // Return cached VTT — instant, no upstream fetch.
      const cachedHeaders = new Headers(corsHeaders);
      cachedHeaders.set("Content-Type", "text/vtt; charset=utf-8");
      cachedHeaders.set("Cache-Control", "public, max-age=86400");
      cachedHeaders.set("X-Cache", "HIT");
      return new Response(cached.body, { status: 200, headers: cachedHeaders });
    }

    try {
      const subRes = await fetch(targetUrl, {
        headers: { ...MZFI_HEADERS, Accept: "text/plain,*/*" },
        signal: AbortSignal.timeout(10000),
      });
      if (!subRes.ok) {
        return Response.json({ error: `Subtitle fetch HTTP ${subRes.status}` }, { status: 502, headers: corsHeaders });
      }
      let text = await subRes.text();

      // Convert SRT → WebVTT (only if it looks like SRT, not already VTT)
      if (!text.startsWith("WEBVTT")) {
        text = "WEBVTT\n\n" + text.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
      }

      const vttHeaders = new Headers(corsHeaders);
      vttHeaders.set("Content-Type", "text/vtt; charset=utf-8");
      vttHeaders.set("Cache-Control", "public, max-age=86400"); // browser cache 24h
      vttHeaders.set("X-Cache", "MISS");

      // Store in CF edge cache (fire-and-forget, 24h TTL).
      const cacheRes = new Response(text, { headers: vttHeaders });
      cache.put(cacheReq, cacheRes.clone()).catch(() => {});

      return new Response(text, { status: 200, headers: vttHeaders });
    } catch (e: any) {
      return Response.json({ error: "Subtitle proxy failed: " + e.message }, { status: 502, headers: corsHeaders });
    }
  }

  // ─── Subtitle fallback (SubDL primary, OpenSubtitles gap-fill) ─────
  // GET /subtitles?tmdbId=933260&type=movie&season=1&episode=1
  // Returns [{language, url}] for Indonesian + English subtitles. SubDL is
  // tried first (free: 2,000 searches + 50 downloads/day, one API key, no
  // login); OpenSubtitles fills any missing language (only if its 3
  // secrets are configured). Each file is downloaded once, converted
  // SRT→VTT, cached at the edge 24h, and served from /subtitles/vtt
  // (stable URL — signed download links expire). Without any secrets,
  // returns {subtitles: []}.
  if (path === "/subtitles" || path === "/subtitles/") {
    const tmdbId = url.searchParams.get("tmdbId");
    const type = url.searchParams.get("type") || "movie";
    const season = url.searchParams.get("season") || "1";
    const episode = url.searchParams.get("episode") || "1";
    if (!tmdbId) {
      return Response.json({ subtitles: [] }, { headers: corsHeaders });
    }

    const cache = edgeCache();
    const listReq = new Request(`https://nobar-cdn-proxy.internal/sub-list2:${type}:${tmdbId}:${season}:${episode}`);
    const listCached = await cache.match(listReq);
    if (listCached) {
      return new Response(listCached.body, { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    const subtitles: Array<{ language: string; url: string }> = [];
    const have = new Set<string>();
    const vttHeaders = () => {
      const h = new Headers(corsHeaders);
      h.set("Content-Type", "text/vtt; charset=utf-8");
      h.set("Cache-Control", "public, max-age=86400");
      return h;
    };

    try {
      // 1) SubDL first.
      const subdlKey = osSecret("SUBDL_API_KEY", env);
      for (const s of await subdlSearch(tmdbId, type, season, episode, env)) {
        const label = s.language === "id" ? "Bahasa Indonesia" : "English";
        const vttReq = new Request(`https://nobar-cdn-proxy.internal/subdl-vtt:${s.url}`);
        if (!(await cache.match(vttReq))) {
          const vtt = await fetchSubtitleVttText(s.url, subdlKey);
          if (!vtt) continue;
          await cache.put(vttReq, new Response(vtt, { headers: vttHeaders() })).catch(() => {});
        }
        subtitles.push({ language: label, url: `${url.origin}/subtitles/vtt?src=subdl&url=${encodeURIComponent(s.url)}` });
        have.add(s.language);
      }

      // 2) OpenSubtitles fills any missing language.
      const osKey = osSecret("OPENSUBTITLES_API_KEY", env);
      if (have.size < 2 && osKey) {
        const q = new URLSearchParams({ tmdb_id: tmdbId, languages: "id,en", order_by: "download_count", order_direction: "desc" });
        if (type === "tv") {
          q.set("type", "episode");
          q.set("season_number", season);
          q.set("episode_number", episode);
        } else {
          q.set("type", "movie");
        }
        const searchRes = await fetch(`${OS_API}/subtitles?${q}`, {
          headers: { "Api-Key": osKey, "User-Agent": "Nobar" },
          signal: AbortSignal.timeout(12000),
        });
        if (searchRes.ok) {
          const searchData: any = await searchRes.json();
          const results: any[] = searchData.data || [];
          // Best file per language (results are ordered by download_count desc).
          const bestByLang = new Map<string, number>();
          for (const r of results) {
            const lang = String(r.attributes?.language || "").toLowerCase();
            if ((lang === "id" || lang === "en") && !have.has(lang) && !bestByLang.has(lang)) {
              const file = (r.attributes?.files || [])[0];
              if (file?.file_id) bestByLang.set(lang, file.file_id);
            }
          }
          for (const [lang, fileId] of bestByLang) {
            const label = lang === "id" ? "Bahasa Indonesia" : "English";
            const vttReq = new Request(`https://nobar-cdn-proxy.internal/os-vtt:${fileId}`);
            if (!(await cache.match(vttReq))) {
              const vtt = await osDownloadVtt(fileId, env);
              if (!vtt) continue;
              await cache.put(vttReq, new Response(vtt, { headers: vttHeaders() })).catch(() => {});
            }
            subtitles.push({ language: label, url: `${url.origin}/subtitles/vtt?src=os&file_id=${fileId}` });
            have.add(lang);
          }
        }
      }

      const out = Response.json({ subtitles }, { headers: corsHeaders });
      await cache.put(listReq, out.clone()).catch(() => {});
      return out;
    } catch {
      return Response.json({ subtitles: [] }, { headers: corsHeaders });
    }
  }

  // GET /subtitles/vtt?src=subdl&url={encoded}  OR  ?src=os&file_id={id}
  // (bare ?file_id= also works — old OpenSubtitles URLs). Serves a cached
  // VTT, re-downloading on edge-cache miss.
  if (path === "/subtitles/vtt") {
    const src = url.searchParams.get("src") || "os";
    const cache = edgeCache();
    const vttHeaders = new Headers(corsHeaders);
    vttHeaders.set("Content-Type", "text/vtt; charset=utf-8");
    vttHeaders.set("Cache-Control", "public, max-age=86400");
    if (src === "subdl") {
      const dlUrl = url.searchParams.get("url") || "";
      if (!dlUrl) {
        return Response.json({ error: "url required" }, { status: 400, headers: corsHeaders });
      }
      const vttReq = new Request(`https://nobar-cdn-proxy.internal/subdl-vtt:${dlUrl}`);
      const cached = await cache.match(vttReq);
      if (cached) {
        return new Response(cached.body, { status: 200, headers: vttHeaders });
      }
      const vtt = await fetchSubtitleVttText(dlUrl, osSecret("SUBDL_API_KEY", env));
      if (!vtt) {
        return Response.json({ error: "subtitles unavailable" }, { status: 502, headers: corsHeaders });
      }
      await cache.put(vttReq, new Response(vtt, { headers: vttHeaders })).catch(() => {});
      return new Response(vtt, { status: 200, headers: vttHeaders });
    }
    const fileId = url.searchParams.get("file_id");
    if (!fileId) {
      return Response.json({ error: "file_id required" }, { status: 400, headers: corsHeaders });
    }
    const vttReq = new Request(`https://nobar-cdn-proxy.internal/os-vtt:${fileId}`);
    const cached = await cache.match(vttReq);
    if (cached) {
      return new Response(cached.body, { status: 200, headers: vttHeaders });
    }
    const vtt = await osDownloadVtt(Number(fileId), env);
    if (!vtt) {
      return Response.json({ error: "subtitles unavailable" }, { status: 502, headers: corsHeaders });
    }
    await cache.put(vttReq, new Response(vtt, { headers: vttHeaders })).catch(() => {});
    return new Response(vtt, { status: 200, headers: vttHeaders });
  }

  // ─── MP4 proxy via raw TCP socket (bypasses CF header injection) ─────
  // This is the KEY: bcdn.hakunaymatata.com blocks CF Workers (427) because
  // fetch() auto-adds Cf-Worker/Cdn-Loop headers. But connect() from
  // cloudflare:sockets opens a raw TLS socket — we manually write HTTP
  // request headers with NO Cf-Worker, NO User-Agent. bcdn accepts (206).
  //
  // Usage: GET /mp4-socket?url={encoded_bcdn_url}
  // Streams back with Range support + CORS headers.
  if ((path === "/mp4-socket" || path === "/mp4-socket/") && socketConnect) {
    const targetUrl = url.searchParams.get("url");
    if (!targetUrl) {
      return Response.json({ error: "url parameter required" }, { status: 400, headers: corsHeaders });
    }

    try {
      const target = new URL(targetUrl);
      const host = target.hostname;
      const port = target.port || "443";
      const reqPath = target.pathname + target.search;
      const range = req.headers.get("range") || "bytes=0-1048575"; // default 1MB

      // Open raw TLS socket to bcdn.
      const socket = socketConnect(`${host}:${port}`, { secureTransport: "on" });
      const writer = socket.writable.getWriter();
      const reader = socket.readable.getReader();

      // Build HTTP request manually — NO Cf-Worker (fetch adds it, connect doesn't).
      // CDN-specific header requirements:
      //   bcdn.    → NO User-Agent (428 for browser UA, 206 for no UA)
      //   bcdnxw.  → Mozilla User-Agent + Referer: mzfi.me (429 without either)
      let extraHeaders = "";
      let userAgent = "";
      if (host.includes("bcdnxw.")) {
        userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
        extraHeaders = "Referer: https://mzfi.me/\r\nOrigin: https://mzfi.me\r\n";
      }
      const uaHeader = userAgent ? `User-Agent: ${userAgent}\r\n` : "";
      const reqLine = `GET ${reqPath} HTTP/1.1\r\nHost: ${host}\r\n${uaHeader}Range: ${range}\r\nAccept: */*\r\n${extraHeaders}Connection: close\r\n\r\n`;
      await writer.write(new TextEncoder().encode(reqLine));
      writer.releaseLock();

      // ── STREAMING: parse headers from first chunk, then stream body ──
      // Previously we buffered 2MB before returning — that delayed TTFB by
      // ~2s on slow connections. Now we:
      //   1. Read first chunk (contains HTTP status + headers + maybe some body)
      //   2. Parse headers, extract status + content-length + content-range
      //   3. Create a ReadableStream that yields body bytes as they arrive
      //   4. Return Response with the stream — browser gets bytes immediately
      const firstChunk = (await reader.read()).value;
      if (!firstChunk) {
        socket.close();
        return Response.json({ error: "empty response from CDN" }, { status: 502, headers: corsHeaders });
      }

      // Find header/body separator (\r\n\r\n).
      let headerEnd = -1;
      for (let i = 0; i < firstChunk.length - 3; i++) {
        if (firstChunk[i] === 13 && firstChunk[i+1] === 10 && firstChunk[i+2] === 13 && firstChunk[i+3] === 10) {
          headerEnd = i; break;
        }
      }
      if (headerEnd < 0) {
        socket.close();
        return Response.json({ error: "no HTTP header separator" }, { status: 502, headers: corsHeaders });
      }

      const headerStr = new TextDecoder().decode(firstChunk.slice(0, headerEnd));
      const statusMatch = headerStr.match(/HTTP\/1\.[01] (\d+)/);
      const status = statusMatch ? parseInt(statusMatch[1]) : 200;

      // Parse response headers.
      const respHeaders = new Headers(corsHeaders);
      for (const line of headerStr.split("\r\n").slice(1)) {
        const idx = line.indexOf(":");
        if (idx > 0) {
          const k = line.slice(0, idx).trim().toLowerCase();
          const v = line.slice(idx + 1).trim();
          if (["content-type", "content-length", "content-range", "accept-ranges"].includes(k)) {
            respHeaders.set(k, v);
          }
        }
      }
      respHeaders.set("Cache-Control", "public, max-age=3600");

      // Body bytes from first chunk (after \r\n\r\n).
      const firstBody = firstChunk.slice(headerEnd + 4);

      // Create a ReadableStream that yields body bytes as they arrive.
      // This is the KEY optimization — browser starts receiving bytes immediately.
      const stream = new ReadableStream({
        start(controller) {
          // Push first chunk's body.
          if (firstBody.length > 0) controller.enqueue(firstBody);
          // Then read remaining chunks from socket.
          (async () => {
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                controller.enqueue(value);
              }
            } catch {
              // Socket closed or error — end stream.
            } finally {
              controller.close();
              try { socket.close(); } catch {}
            }
          })();
        },
        cancel() {
          // Browser cancelled (e.g., user seeked away) — close socket.
          try { socket.close(); } catch {}
        },
      });

      return new Response(stream, { status, headers: respHeaders });
    } catch (e: any) {
      return Response.json({ error: "Socket proxy failed: " + e.message }, { status: 502, headers: corsHeaders });
    }
  }

  // ─── MP4 proxy endpoint (SMART — adds correct headers per CDN) ──
  // GET /mp4?url={encoded_mp4_url}
  // NOTE: This uses fetch() which adds CF headers → bcdn returns 427.
  // Use /mp4-socket (above) for bcdn/bcdnxw URLs. This /mp4 route is
  // kept as fallback for non-CF-blocking CDNs (e.g., bcdnxw with Referer).
  if (path === "/mp4" || path === "/mp4/") {
    const targetUrl = url.searchParams.get("url");
    if (!targetUrl) {
      return Response.json({ error: "url parameter required" }, { status: 400, headers: corsHeaders });
    }

    const mp4Headers: Record<string, string> = {
      "Accept": "*/*",
      "Accept-Language": "en-US,en;q=0.9",
    };

    // Smart header injection based on CDN domain
    if (targetUrl.includes("bcdn.hakunaymatata.com")) {
      // vidlink.pro MP4 CDN — rejects browser UA (428/427), send no UA
      // Don't set User-Agent at all
    } else if (targetUrl.includes("bcdnxw.hakunaymatata.com")) {
      // mzfi.me MP4 CDN — requires Referer anti-leech
      mp4Headers["Referer"] = "https://mzfi.me/";
      mp4Headers["Origin"] = "https://mzfi.me";
      mp4Headers["User-Agent"] = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36";
    } else {
      // Default: send browser UA
      mp4Headers["User-Agent"] = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36";
    }

    // Optional mbtoken for mzfi DASH CDN (sbcdnw)
    const mbtoken = url.searchParams.get("mbtoken");
    if (mbtoken && targetUrl.includes("sbcdnw")) {
      mp4Headers["X-MB-Token"] = mbtoken;
      mp4Headers["Referer"] = "https://movieboxhd.net/";
      mp4Headers["Origin"] = "https://movieboxhd.net";
      mp4Headers["User-Agent"] = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36";
    }

    const range = req.headers.get("range");
    if (range) mp4Headers["Range"] = range;

    try {
      const mp4Res = await fetch(targetUrl, { headers: mp4Headers, redirect: "follow" });
      const respHeaders = new Headers(corsHeaders);
      const ct = mp4Res.headers.get("content-type");
      const cl = mp4Res.headers.get("content-length");
      const cr = mp4Res.headers.get("content-range");
      const ar = mp4Res.headers.get("accept-ranges");
      if (ct) respHeaders.set("Content-Type", ct);
      if (cl) respHeaders.set("Content-Length", cl);
      if (cr) respHeaders.set("Content-Range", cr);
      if (ar) respHeaders.set("Accept-Ranges", ar);
      respHeaders.set("Cache-Control", "public, max-age=3600");
      return new Response(mp4Res.body, { status: mp4Res.status, headers: respHeaders });
    } catch (e: any) {
      return Response.json({ error: "MP4 fetch failed: " + e.message }, { status: 502, headers: corsHeaders });
    }
  }

  // ─── mzfi stream resolver ─────────────────────────────────────────
  // GET /mzfi/{tmdbId}?kind=movie&title={title}&year={year}
  // Searches mzfi.me for the movie, gets stream URLs, returns proxied MP4 sources.
  // The Worker handles all mzfi auth (Cookie + Referer) server-side.
  // Browser plays via /mp4 proxy (Worker adds Referer for bcdnxw CDN).
  const mzfiMatch = path.match(/^\/mzfi\/(\d+)$/);
  if (mzfiMatch) {
    const tmdbId = Number(mzfiMatch[1]);
    const kind = (url.searchParams.get("kind") || "movie") as "movie" | "tv";
    const title = url.searchParams.get("title") || "";
    const year = url.searchParams.get("year") || "";

    if (!title) {
      return Response.json({ sources: [], subtitles: [], error: "title required" }, { headers: corsHeaders });
    }

    try {
      const token = await getMzfiToken();
      if (!token) {
        return Response.json({ sources: [], subtitles: [], error: "mzfi token failed" }, { headers: corsHeaders });
      }

      // Search mzfi for the movie (via h5-api — mzfi.me 429s the Worker)
      // mb_token cookie is required (mzfi SPA sets it via JavaScript).
      const mbTokenValue = encodeURIComponent(JSON.stringify(token));
      const mbCookie = `mb_token=${mbTokenValue}; mb_guest_token=${mbTokenValue}; token=${token}`;
      const searchRes = await fetch("https://h5-api.aoneroom.com/wefeed-h5api-bff/subject/search", {
        method: "POST",
        headers: { ...MZFI_HEADERS, Authorization: `Bearer ${token}`, "Content-Type": "application/json", Cookie: mbCookie },
        body: JSON.stringify({ keyword: title, page: 1, perPage: 20 }),
      });
      const searchData = await searchRes.json();
      const items = searchData?.data?.items || [];

      // Find matching item (title + year)
      let target: any = null;
      const normTitle = title.toLowerCase().replace(/[^a-z0-9]/g, "");
      for (const item of items) {
        const itemNorm = (item.title || "").toLowerCase().replace(/[^a-z0-9]/g, "");
        const itemYear = (item.releaseDate || "").slice(0, 4);
        if (itemNorm === normTitle && (itemYear === year || Math.abs(Number(itemYear) - Number(year)) <= 1)) {
          target = item;
          break;
        }
      }
      // Fuzzy match
      if (!target) {
        for (const item of items) {
          const itemNorm = (item.title || "").toLowerCase().replace(/[^a-z0-9]/g, "");
          if (itemNorm.includes(normTitle) || normTitle.includes(itemNorm)) {
            target = item;
            break;
          }
        }
      }

      if (!target) {
        return Response.json({ sources: [], subtitles: [], error: "not found in mzfi" }, { headers: corsHeaders });
      }

      // Call /subject/play
      const seParam = kind === "tv" ? "1" : "0";
      const epParam = kind === "tv" ? "1" : "0";
      const playUrl = `https://h5-api.aoneroom.com/wefeed-h5api-bff/subject/play?subjectId=${target.subjectId}&se=${seParam}&ep=${epParam}&detailPath=${target.detailPath}&streamSignType=1&supportCodecs%5Bh264%5D=1`;
      const playRes = await fetch(playUrl, {
        headers: { ...MZFI_HEADERS, Authorization: `Bearer ${token}`, Cookie: mbCookie, Referer: `https://mzfi.me/spa/videoPlayPage/movies/${target.detailPath}?id=${target.subjectId}` },
      });
      const playData = await playRes.json();
      const data = playData?.data;
      if (!data) {
        return Response.json({ sources: [], subtitles: [], error: "play failed" }, { headers: corsHeaders });
      }

      const streams = data.streams || [];
      const sources: any[] = [];

      for (const s of streams) {
        if (s.url) {
          // Direct URL — the Service Worker injects Referer: mzfi.me.
          // (Was: broken /mp4 proxy construction using undefined
          // isStaticMode/CDN_PROXY_URL — that ReferenceError made this
          // endpoint always return empty.)
          sources.push({
            quality: `${s.id || "auto"}p`,
            url: s.url,
            provider: "mzfi.me",
            type: "mp4",
          });
        }
      }

      // Also extract subtitles
      const subtitles: any[] = [];
      const captions = data.captions || [];
      // mzfi returns captions via separate API call — skip for now

      return Response.json({ sources, subtitles }, { headers: corsHeaders });
    } catch (e: any) {
      return Response.json({ sources: [], subtitles: [], error: e.message }, { headers: corsHeaders });
    }
  }

  if (path === "/test-mzfi") {
    // Diagnostic: can the Worker mint a guest token? (h5-api, same host
    // getMzfiToken uses — mzfi.me 429s Worker IPs, verified 2026-12-06.)
    try {
      const r = await fetch("https://h5-api.aoneroom.com/wefeed-h5api-bff/home?page=1", {
        headers: MZFI_HEADERS,
      });
      const text = await r.text();
      const setCookie = r.headers.get("set-cookie") || "NONE";
      const xUser = r.headers.get("x-user") || "NONE";
      return Response.json({
        status: r.status,
        bodyLen: text.length,
        setCookie: setCookie.slice(0, 100),
        xUser: xUser.slice(0, 100),
        hasToken: setCookie.includes("token") || xUser.includes("token"),
      }, { headers: corsHeaders });
    } catch (e: any) {
      return Response.json({ error: e.message }, { headers: corsHeaders });
    }
  }

  // ─── mzfi play proxy (uses h5-api.aoneroom.com — NOT mzfi.me) ──
  // GET /mzfi-play?subjectId={id}&detailPath={path}&token={token}&kind={kind}
  // h5-api.aoneroom.com does NOT 429 CF Worker (unlike mzfi.me).
  // mb_token cookie is required (mzfi SPA sets via JavaScript).
  if (path === "/mzfi-play" || path === "/mzfi-play/") {
    const subjectId = url.searchParams.get("subjectId") || "";
    const detailPath = url.searchParams.get("detailPath") || "";
    const token = url.searchParams.get("token") || "";
    const kind = url.searchParams.get("kind") || "movie";

    if (!subjectId || !detailPath || !token) {
      return Response.json({ error: "subjectId, detailPath, token required" }, { status: 400, headers: corsHeaders });
    }

    // Cache at CF edge (5h — streams URL valid for 6h based on JWT ws field).
    // KEY: h5-api rate-limits per IP — first call returns streams, subsequent
    // calls return hasResource=false. Caching means we only hit h5-api ONCE
    // per movie, then serve from edge cache forever.
    const cacheKey = `mzfi-play:${subjectId}:${detailPath}`;
    const cache = edgeCache();
    const cacheReq = new Request(`https://nobar-cdn-proxy.internal/${cacheKey}`);
    const cached = await cache.match(cacheReq);
    if (cached) {
      const data = await cached.json();
      return Response.json({ ...data, cached: true }, { headers: corsHeaders });
    }

    const seParam = kind === "tv" ? "1" : "0";
    const epParam = kind === "tv" ? "1" : "0";
    const playUrl = `https://h5-api.aoneroom.com/wefeed-h5api-bff/subject/play?subjectId=${subjectId}&se=${seParam}&ep=${epParam}&detailPath=${detailPath}&streamSignType=1&supportCodecs%5Bh264%5D=1`;

    // mb_token = URL-encoded JSON string: %22<jwt>%22
    const mbTokenValue = encodeURIComponent(JSON.stringify(token));

    try {
      const playRes = await fetch(playUrl, {
        headers: {
          ...MZFI_HEADERS,
          Authorization: `Bearer ${token}`,
          Cookie: `mb_token=${mbTokenValue}; mb_guest_token=${mbTokenValue}; token=${token}`,
          Referer: `https://mzfi.me/spa/videoPlayPage/movies/${detailPath}?id=${subjectId}`,
          Origin: "https://mzfi.me",
        },
      });
      const playText = await playRes.text();
      let playData;
      try { playData = JSON.parse(playText); } catch { playData = null; }
      const data = playData?.data;
      if (!data) {
        return Response.json({ sources: [], subtitles: [], error: `play failed: HTTP ${playRes.status}` }, { headers: corsHeaders });
      }

      const streams = data.streams || [];
      const sources: any[] = [];

      for (const s of streams) {
        if (s.url) {
          sources.push({
            quality: `${s.resolutions || s.id || "auto"}p`,
            url: s.url, // direct URL — SW injects Referer:mzfi.me
            provider: "mzfi (bcdnxw)",
            type: "mp4",
          });
        }
      }

      const responseData = { sources, subtitles: [] };

      // Cache successful results (5h) — h5-api rate-limits per IP.
      if (sources.length > 0) {
        const cacheRes = new Response(JSON.stringify(responseData), {
          headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=18000" },
        });
        cache.put(cacheReq, cacheRes.clone()).catch(() => {});
      }

      return Response.json(responseData, { headers: corsHeaders });
    } catch (e: any) {
      return Response.json({ sources: [], subtitles: [], error: e.message }, { status: 502, headers: corsHeaders });
    }
  }

  // ─── videonode.de resolver endpoints ─────────────────────────────
  // RE'd flow (see RE-BREAKTHROUGH.md):
  //   /videonode/health         → health check
  //   /videonode/resolve?title=&year= → search lk21.de → find videonode ID → p2p HLS
  //   /videonode/play?id=<videonode_id>&host=p2p → direct resolve by ID
  //
  // p2p flow (EASIEST, no auth, no PoW):
  //   1. POST videonode.de/api.php  body: host=p2p&id=<id>
  //      → {embedUrl: "https://playcdn.de/<slug>?cb=3"}
  //   2. GET playcdn.de/verify/<slug>
  //      → {fileUrl: "https://stream.playcdn.de/playlist/<hash>/1/0.m3u8?x=1"}
  //   3. HLS URL is CORS-open (ACAO: *) → browser plays via hls.js directly
  if (path === "/videonode/health") {
    return Response.json(
      { ok: true, version: "1.0.0", service: "videonode-resolver" },
      { headers: corsHeaders }
    );
  }

  // Debug endpoint: fetch a URL and return status + snippet
  if (path === "/videonode/scrape") {
    const targetUrl = url.searchParams.get("url") || "";
    if (!targetUrl) return Response.json({ error: "url required" }, { headers: corsHeaders });
    try {
      const res = await fetch(targetUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          "Accept": "text/html",
        },
        redirect: "follow",
      });
      const html = await res.text();
      const m = html.match(/videonode\.de\/iframe3\/(p2p|cast|hydrax)\/[A-Za-z0-9_-]+/);
      return Response.json({
        status: res.status,
        length: html.length,
        hasCfChallenge: html.includes("Just a moment"),
        videonodeUrl: m ? m[0] : null,
        snippet: html.substring(0, 500),
      }, { headers: corsHeaders });
    } catch (e: any) {
      return Response.json({ error: e.message }, { headers: corsHeaders });
    }
  }

  // Direct resolve by videonode.de ID (when caller already knows the ID)
  if (path === "/videonode/play") {
    const id = url.searchParams.get("id") || "";
    const host = url.searchParams.get("host") || "p2p";
    if (!id) {
      return Response.json({ error: "id parameter required" }, { status: 400, headers: corsHeaders });
    }
    try {
      const result = await videonodeResolveById(id, host as "p2p" | "cast" | "hydrax");
      return Response.json(result, { headers: corsHeaders });
    } catch (e: any) {
      return Response.json({ sources: [], error: e.message }, { status: 502, headers: corsHeaders });
    }
  }

  // Search + resolve by title/year (tries to find videonode.de ID from lk21.de)
  if (path === "/videonode/resolve") {
    const title = url.searchParams.get("title") || "";
    const year = url.searchParams.get("year") || "";
    if (!title) {
      return Response.json({ error: "title parameter required" }, { status: 400, headers: corsHeaders });
    }
    try {
      // Cache: lk21.de scraping is expensive (CF challenge may rate-limit)
      const cacheKey = `videonode:${title}:${year}`;
      const cache = edgeCache();
      const cacheReq = new Request(`https://nobar-cdn-proxy.internal/${cacheKey}`);
      const cached = await cache.match(cacheReq);
      if (cached) return cached.clone();

      // Step 1: Search lk21.de for the movie → get videonode.de iframe URL
      const videonodeUrl = await videonodeSearch(title, year);
      if (!videonodeUrl) {
        const resp = Response.json({ sources: [], subtitles: [] }, { headers: corsHeaders });
        return resp;
      }

      // Step 2: Extract the videonode.de ID + host from the URL
      // URL format: https://videonode.de/iframe3/<host>/<id>
      const m = videonodeUrl.match(/videonode\.de\/iframe3\/(p2p|cast|hydrax)\/([A-Za-z0-9_-]+)/);
      if (!m) {
        return Response.json({ sources: [], error: "could not parse videonode URL" }, { headers: corsHeaders });
      }
      const [, vhost, vid] = m;

      // Step 3: Resolve via p2p flow (easiest, no auth)
      const result = await videonodeResolveById(vid, vhost as "p2p" | "cast" | "hydrax");

      const response = Response.json(result, { headers: corsHeaders });
      // Cache for 1 hour
      const cacheRes = response.clone();
      cache.put(cacheReq, cacheRes.clone()).catch(() => {});
      return response;
    } catch (e: any) {
      return Response.json({ sources: [], error: e.message }, { status: 502, headers: corsHeaders });
    }
  }

  // ─── lk21 resolver endpoints ──────────────────────────────────────
  // RE'd flow: see RESEARCH.md for the full write-up.
  //   /lk21/health              → health check
  //   /lk21/search?q={query}    → search lk21official.fun, return slugs
  //   /lk21/resolve?title=&year=&kind= → full pipeline → CORS-open HLS URL
  //
  // The browser plays the resolved HLS DIRECTLY from putarin.{biz|xyz} +
  // lowhls9.stream121.space (both CORS-open, ACAO:*). Zero proxy egress.
  if (path === "/lk21/health") {
    return Response.json(
      { ok: true, version: "1.1.0", service: "lk21-resolver (cached)" },
      { headers: corsHeaders }
    );
  }

  if (path === "/lk21/search") {
    const q = url.searchParams.get("q") || "";
    if (!q) {
      return Response.json({ error: "q parameter required" }, { status: 400, headers: corsHeaders });
    }
    try {
      const results = await lk21Search(q);
      return Response.json({ query: q, count: results.length, results }, { headers: corsHeaders });
    } catch (e: any) {
      return Response.json({ error: e.message }, { status: 502, headers: corsHeaders });
    }
  }

  if (path === "/lk21/resolve") {
    const title = url.searchParams.get("title") || "";
    const year = url.searchParams.get("year") || undefined;
    const kind = (url.searchParams.get("kind") || "movie") as "movie" | "tv";

    if (!title) {
      return Response.json({ error: "title parameter required" }, { status: 400, headers: corsHeaders });
    }

    // ── Cache: lk21 rate-limits the CF Worker IP (403 after ~4 requests).
    // Cache the resolved HLS URL for 5 hours (JWT TTL is 6h). This means:
    //   - First request for a title → fetch from lk21 (1 API call)
    //   - All subsequent requests for the same title → served from cache
    // For 1000 unique movies, that's only 1000 lk21 fetches total (ever).
    // Without caching, 100 users browsing 10 movies each = 1000 fetches
    // → instant 403 ban.
    const cacheKey = `lk21:${kind}:${title}:${year || ""}`;
    const cache = edgeCache();
    const cacheReq = new Request(`https://nobar-cdn-proxy.internal/${cacheKey}`);
    const cached = await cache.match(cacheReq);
    if (cached) {
      const data = await cached.json();
      return Response.json({ ...data, cached: true }, { headers: corsHeaders });
    }

    try {
      const result = await lk21Resolve(title, year, kind);
      const responseData = { title, year, kind, ...result };
      // Only cache successful resolutions (sources.length > 0).
      // Don't cache failures — lk21 might have the movie next time.
      if (result.sources.length > 0) {
        const cacheRes = new Response(JSON.stringify(responseData), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "public, max-age=18000", // 5 hours
          },
        });
        // Fire-and-forget cache put (don't block the response).
        cache.put(cacheReq, cacheRes.clone()).catch(() => {});
      }
      return Response.json(responseData, { headers: corsHeaders });
    } catch (e: any) {
      return Response.json(
        { sources: [], subtitles: [], error: e.message },
        { status: 502, headers: corsHeaders }
      );
    }
  }

  return Response.json({ error: "Not found" }, { status: 404, headers: corsHeaders });
}

// ════════════════════════════════════════════════════════════════════
// lk21 Resolver — merged into cdn-proxy (single Bun process, port 3003)
// ════════════════════════════════════════════════════════════════════
// Reverse-engineered flow for lk21official.fun → putarin.{biz|xyz} → HLS.
// See RESEARCH.md for the full write-up + verification results.
//
// Pipeline:
//   1. Search lk21official.fun/?s={title} → parse <a href> for slug
//   2. Fetch lk21official.fun/{slug}/ → extract <iframe src="putarin.{biz|xyz}/e/{code}">
//   3. Fetch putarin.{biz|xyz}/e/{code} → extract window.__PX = {n, d, v}
//   4. GET putarin.{biz|xyz}/api/pk?n={n} → 64-hex AES-256 key
//   5. AES-256-GCM decrypt (IV = d[0:12], ct = d[12:]) → {file:"/api/hls?t={JWT}", type:"hls"}
//   6. Return https://putarin.{biz|xyz}/api/hls?t={JWT} (CORS-open, plays via hls.js)

const LK21_BASE = "https://lk21official.fun";
const PUTARIN_BIZ = "https://putarin.biz";
const PUTARIN_XYZ = "https://putarin.xyz";

// Dedicated headers for lk21/putarin — do NOT reuse MZFI_HEADERS (which sends
// Origin: mzfi.me + Accept: application/json, causing lk21 to 403 or return
// empty results). lk21 is a WordPress site that expects HTML requests with
// a normal browser UA + no foreign Origin/Referer.
const LK21_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
};

async function lk21FetchText(targetUrl: string, referer?: string): Promise<string> {
  // Retry with backoff — lk21 rate-limits the CF Worker IP (403 after ~4
  // rapid requests). ONE retry (3s) only: the caller has an overall time
  // budget, and a hard-limited IP won't recover by retrying more.
  // (2026-12-06: unbounded retries made /lk21/resolve hang 22–35s+.)
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(targetUrl, {
      headers: referer
        ? { ...LK21_HEADERS, Referer: referer }
        : LK21_HEADERS,
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) return res.text();
    if (res.status === 403 && attempt < 1) {
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    throw new Error(`HTTP ${res.status} for ${targetUrl}`);
  }
  throw new Error(`Max retries exceeded for ${targetUrl}`);
}

// base64 → Uint8Array (handles JSON-escaped \/ and URL-safe chars)
function lk21B64ToBytes(s: string): Uint8Array {
  const clean = s.replace(/\\\//g, "/").replace(/-/g, "+").replace(/_/g, "/");
  const b = atob(clean);
  const u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return u;
}

// hex string → Uint8Array
function lk21HexToBytes(s: string): Uint8Array {
  const u = new Uint8Array(s.length >> 1);
  for (let i = 0; i < u.length; i++) {
    u[i] = parseInt(s.substr(i << 1, 2), 16);
  }
  return u;
}

// Step 1+2: Search lk21 → array of {slug, title, url}
async function lk21Search(query: string): Promise<
  Array<{ slug: string; title: string; url: string }>
> {
  const html = await lk21FetchText(`${LK21_BASE}/?s=${encodeURIComponent(query)}`);
  const results: Array<{ slug: string; title: string; url: string }> = [];
  const seen = new Set<string>();

  // Match: <a href="https://lk21official.fun/{slug}/" ...>
  // Skip nav/genre/country/year/wp-* paths.
  const re = /href="https:\/\/lk21official\.fun\/([^"/]+)\/"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const slug = m[1];
    if (seen.has(slug)) continue;
    if (
      /^(wp-json|wp-admin|wp-content|wp-includes|wp-login|feed|rss|search|page|category|tag|abjad|genre|country|year|populer|latest|rating|release|most-commented|top-movie-today|quality|series-terbaru|privacy-policy|dmca|about|contact|disclaimer|sitemap|serial-terbaru|film-terbaru)$/i.test(
        slug
      )
    ) {
      continue;
    }
    seen.add(slug);
    const title = slug.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    results.push({ slug, title, url: `${LK21_BASE}/${slug}/` });
  }
  return results;
}

// Step 3: Fetch movie detail page, extract putarin embed code + domain
async function lk21ExtractPutarinCode(
  movieUrl: string
): Promise<{ code: string; base: string } | null> {
  const html = await lk21FetchText(movieUrl, LK21_BASE + "/");
  // <iframe src="https://putarin.{biz|xyz}/e/{code}" ...>
  // Also: puterin.biz (third domain, same player software)
  const m = html.match(
    /src="(https?:\/\/(?:putarin\.(biz|xyz)|puterin\.biz)\/e\/([A-Za-z0-9_-]+))"/
  );
  if (!m) return null;
  // For puterin.biz, the base is puterin.biz itself (no .xyz variant).
  const domain = m[2] || "biz"; // "biz" used for both putarin.biz and puterin.biz
  const base = m[1].match(/https?:\/\/[^/]+/)?.[0] || PUTARIN_BIZ;
  return { code: m[3], base };
}

// Step 4: Fetch putarin embed, extract __PX blob
async function lk21ExtractPXBlob(
  code: string,
  base: string
): Promise<{ n: string; d: string }> {
  const html = await lk21FetchText(`${base}/e/${code}`, `${base}/`);
  const m = html.match(
    /window\.__PX\s*=\s*(\{"n":"([^"]+)","d":"([^"]+)","v":"[^"]*"\})/
  );
  if (!m) throw new Error("Could not parse __PX from putarin page");
  return { n: m[2], d: m[3] };
}

// Step 5: Fetch AES-256 key from /api/pk
async function lk21FetchPk(nonce: string, base: string): Promise<string> {
  const res = await fetch(`${base}/api/pk?n=${encodeURIComponent(nonce)}`, {
    headers: { ...LK21_HEADERS, Referer: `${base}/` },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`/api/pk HTTP ${res.status}`);
  const key = (await res.text()).trim();
  if (key.length < 64) throw new Error(`Key too short: ${key.length} chars`);
  return key;
}

// Step 6: AES-256-GCM decrypt → PLAYER config JSON
async function lk21DecryptPlayer(
  px: { n: string; d: string },
  base: string
): Promise<{ file: string; type: string }> {
  const keyHex = await lk21FetchPk(px.n, base);
  const raw = lk21B64ToBytes(px.d);
  const iv = raw.slice(0, 12);
  const ct = raw.slice(12);
  const keyBytes = lk21HexToBytes(keyHex);

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-GCM" },
    false,
    ["decrypt"]
  );
  const ptBuffer = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    cryptoKey,
    ct
  );
  const text = new TextDecoder().decode(ptBuffer);
  return JSON.parse(text);
}

// Full pipeline: title → playable HLS URL
async function lk21Resolve(
  title: string,
  year?: string,
  kind: "movie" | "tv" = "movie"
): Promise<{
  sources: Array<{ quality: string; url: string; provider: string; type: string }>;
  subtitles: Array<{ language: string; url: string }>;
}> {
  // ── Overall time budget (2026-12-06): without one, a rate-limited or
  // slow lk21 made /lk21/resolve hang 22–35s+ and return empty anyway,
  // while the browser had already given up (client timeout 20s). Fail
  // fast so the client moves on to mzfi / MP4 / embed instead of waiting.
  const deadline = Date.now() + 12000;
  const pastDeadline = () => Date.now() > deadline;

  // 1. Search lk21 by title. Try at most 2 query variants:
  //    - Original title (e.g., "The Dark Knight")
  //    - Without "The" prefix (e.g., "Dark Knight" — lk21 often drops articles)
  // Year-appended variants were dropped: the year is already used in
  // scoring below, and each extra variant costs a fetch against lk21's
  // per-IP rate limit.
  const variants = [title];
  if (/^the\s+/i.test(title)) variants.push(title.replace(/^the\s+/i, ""));

  let results: Array<{ slug: string; title: string; url: string }> = [];
  for (const q of variants) {
    if (pastDeadline()) break;
    try {
      const r = await lk21Search(q);
      if (r.length > 0) {
        results = r;
        break;
      }
    } catch {
      // Try next variant
    }
  }

  // FALLBACK: If search returned 0 (lk21 rate-limits CF IP after ~4 requests),
  // try the direct URL pattern. lk21 uses predictable slugs:
  //   "Top Gun: Maverick" → /top-gun-maverick/
  //   "Oppenheimer" → /oppenheimer/
  // We construct the slug from the title + year, then HEAD-check the URL.
  if (results.length === 0 && !pastDeadline()) {
    const slugGuess = title
      .toLowerCase()
      .replace(/[''`]/g, "")
      .replace(/[:;,\(\)\.\!\?]/g, "")
      .replace(/&/g, "and")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, "");
    // Try with and without year suffix
    const guesses = year ? [slugGuess, `${slugGuess}-${year}`] : [slugGuess];
    for (const slug of guesses) {
      if (pastDeadline()) break;
      const directUrl = `${LK21_BASE}/${slug}/`;
      try {
        // GET request (5s budget) — if 200, the movie exists at this URL.
        const checkRes = await fetch(directUrl, {
          method: "GET",
          headers: LK21_HEADERS,
          signal: AbortSignal.timeout(5000),
        });
        if (checkRes.ok) {
          // Verify it's actually a movie page (has putarin/puterin embed).
          const html = await checkRes.text();
          if (html.includes("putarin.") || html.includes("puterin.")) {
            results = [{ slug, title, url: directUrl }];
            break;
          }
        }
      } catch {
        // Try next guess
      }
    }
  }

  if (results.length === 0) {
    return { sources: [], subtitles: [] };
  }

  // 2. Pick the best match (normalized title match, year tiebreaker).
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const wantNorm = norm(title);
  // Also normalize without "the" prefix for matching against lk21 slugs
  // that drop articles (e.g., "Dark Knight" vs "the-dark-knight").
  const wantNormNoArticle = norm(title.replace(/^the\s+/i, ""));

  let best: { slug: string; title: string; url: string } | null = null;
  let bestScore = 0;
  for (const r of results) {
    const slugNorm = norm(r.slug);
    let score = 0;
    if (slugNorm === wantNorm || slugNorm === wantNormNoArticle) score = 100;
    else if (slugNorm.startsWith(wantNorm) || wantNorm.startsWith(slugNorm)) score = 80;
    else if (slugNorm.startsWith(wantNormNoArticle) || wantNormNoArticle.startsWith(slugNorm)) score = 80;
    else if (slugNorm.includes(wantNorm) || wantNorm.includes(slugNorm)) score = 60;
    else if (slugNorm.includes(wantNormNoArticle) || wantNormNoArticle.includes(slugNorm)) score = 60;
    if (year && slugNorm.endsWith(norm(year))) score += 10;
    if (score > bestScore) {
      bestScore = score;
      best = r;
    }
  }
  if (!best || bestScore < 60) {
    return { sources: [], subtitles: [] };
  }

  // 3. Fetch the movie detail page → extract putarin embed code + domain.
  if (pastDeadline()) {
    return { sources: [], subtitles: [] };
  }
  const putarin = await lk21ExtractPutarinCode(best.url);
  if (!putarin) {
    return { sources: [], subtitles: [] };
  }

  // 4. Fetch the putarin embed page → extract __PX blob.
  if (pastDeadline()) {
    return { sources: [], subtitles: [] };
  }
  const px = await lk21ExtractPXBlob(putarin.code, putarin.base);

  // 5. Decrypt the PLAYER config → get the HLS file URL.
  const player = await lk21DecryptPlayer(px, putarin.base);

  // The file is a relative URL like "/api/hls?t={JWT}". Make absolute.
  let hlsUrl = player.file;
  if (hlsUrl.startsWith("/")) {
    hlsUrl = putarin.base + hlsUrl;
  }

  return {
    sources: [
      {
        quality: "Auto",
        url: hlsUrl,
        provider: `lk21 (putarin.${putarin.base.includes(".xyz") ? "xyz" : "biz"})`,
        type: "hls-direct", // CORS-open, browser plays via hls.js (zero proxy egress)
      },
    ],
    subtitles: [], // putarin doesn't embed subs in the m3u8
  };
}

// ─── Entry point: works as BOTH Cloudflare Worker AND Bun server ─────
// Detects runtime:
//   - Cloudflare Workers: `globalThis.caches` exists, no `Bun`
//   - Bun: `Bun` global exists
//   - Node.js: neither (fallback to manual server)

// Only start Bun server if running in Bun (not Cloudflare Workers)
try {
  if (typeof (globalThis as any).Bun !== "undefined") {
    const server = (globalThis as any).Bun.serve({
      port: PORT,
      fetch: handleRequest,
    });
    console.log(`[cdn-proxy] Listening on http://0.0.0.0:${PORT}`);
  }
} catch (e) {
  // Cloudflare Workers — do nothing (worker.ts handles the export)
}

// NOTE: Cloudflare Worker export is in worker.ts (not here).
// This file is the Bun dev server entry point only.
// Bun auto-detects `export default { fetch }` and starts a server on port 3000,
// which conflicts with Next.js dev server.

// ─── videonode.de resolver functions ──────────────────────────────
// Reverse-engineered from videonode.de iframe3 endpoints.
// See RE-BREAKTHROUGH.md for full details.

// Search lk21.de for a movie → extract videonode.de iframe URL
async function videonodeSearch(title: string, year: string): Promise<string | null> {
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
  
  const norm = (s: string) => s.toLowerCase()
    .replace(/[''`]/g, "")
    .replace(/[:;,.!?()]/g, " ")
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  
  const baseSlug = norm(title);
  const slugVariants = year
    ? [`${baseSlug}-${year}`, baseSlug]
    : [baseSlug];
  
  // Domains to try (in order):
  // 1. tv13.lk21official.cc — the actual backend (lk21.de redirects here)
  // 2. lk21.de — redirects to tv13.lk21official.cc
  // CF Workers might have different IP reputation → may bypass CF challenge
  const domains = [
    "https://tv13.lk21official.cc",
    "https://lk21.de",
  ];
  
  // URL patterns to try per domain:
  // - /<slug> (tv13 direct pattern, no /movie/ prefix)
  // - /movie/<slug>/ (lk21.de pattern)
  const urlPatterns = [
    (slug: string) => `/${slug}`,
    (slug: string) => `/${slug}/`,
    (slug: string) => `/movie/${slug}/`,
    (slug: string) => `/movie/${slug}`,
  ];
  
  for (const slug of slugVariants) {
    for (const domain of domains) {
      for (const pattern of urlPatterns) {
        try {
          const movieUrl = `${domain}${pattern(slug)}`;
          const res = await fetch(movieUrl, {
            headers: {
              "User-Agent": UA,
              "Accept": "text/html,application/xhtml+xml",
              "Accept-Language": "en-US,en;q=0.9",
            },
            redirect: "follow",
          });
          if (!res.ok) continue;
          const html = await res.text();
          
          // Check for CF challenge
          if (html.includes("Just a moment") || html.includes("cf-challenge")) continue;
          
          // Extract videonode.de iframe URL
          const m = html.match(/https:\/\/videonode\.de\/iframe3\/(p2p|cast|hydrax)\/[A-Za-z0-9_-]+/);
          if (m) return m[0];
        } catch {
          // try next
        }
      }
    }
  }
  
  // If direct URLs failed, try search page
  for (const domain of domains) {
    try {
      const searchUrl = `${domain}/?s=${encodeURIComponent(title)}`;
      const res = await fetch(searchUrl, {
        headers: { "User-Agent": UA, "Accept": "text/html" },
        redirect: "follow",
      });
      if (!res.ok) continue;
      const html = await res.text();
      if (html.includes("Just a moment")) continue;
      
      // Find movie links
      const movieLinks = html.match(/href="https:\/\/(?:lk21\.de|tv13\.lk21official\.cc)\/(?:movie\/)?([^"\/]+)\/?"/g);
      if (movieLinks) {
        for (const link of movieLinks.slice(0, 5)) {
          const slug = link.match(/\/(?:movie\/)?([^"\/]+)/)?.[1];
          if (!slug) continue;
          // Fetch movie page → extract videonode iframe
          const movieRes = await fetch(`${domain}/${slug}`, {
            headers: { "User-Agent": UA, "Accept": "text/html" },
            redirect: "follow",
          });
          if (!movieRes.ok) continue;
          const movieHtml = await movieRes.text();
          if (movieHtml.includes("Just a moment")) continue;
          const m = movieHtml.match(/https:\/\/videonode\.de\/iframe3\/(p2p|cast|hydrax)\/[A-Za-z0-9_-]+/);
          if (m) return m[0];
        }
      }
    } catch {
      // search failed
    }
  }
  
  return null;
}

// Resolve videonode.de ID → playable HLS URL (p2p flow)
async function videonodeResolveById(
  id: string,
  host: "p2p" | "cast" | "hydrax"
): Promise<{
  sources: Array<{ quality: string; url: string; provider: string; type: string }>;
  subtitles: Array<{ language: string; url: string }>;
}> {
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
  
  // Step 1: POST videonode.de/api.php → get embedUrl
  const apiRes = await fetch("https://videonode.de/api.php", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Referer": "https://videonode.de/",
      "User-Agent": UA,
    },
    body: `host=${host}&id=${id}`,
  });
  if (!apiRes.ok) throw new Error(`videonode api.php HTTP ${apiRes.status}`);
  const apiData = await apiRes.json() as { embedUrl?: string; error?: string };
  if (!apiData.embedUrl) throw new Error(`videonode api.php error: ${apiData.error || "no embedUrl"}`);
  
  // Step 2: For p2p host → extract slug from embedUrl → GET playcdn.de/verify/<slug>
  if (host === "p2p") {
    // embedUrl = "https://playcdn.de/<slug>?cb=3"
    const slug = apiData.embedUrl.split("/").pop()?.split("?")[0];
    if (!slug) throw new Error("could not extract slug from playcdn embedUrl");
    
    const verifyRes = await fetch(`https://playcdn.de/verify/${slug}`, {
      headers: { "User-Agent": UA, "Referer": "https://playcdn.de/" },
    });
    if (!verifyRes.ok) throw new Error(`playcdn verify HTTP ${verifyRes.status}`);
    const verifyData = await verifyRes.json() as { status?: string; fileUrl?: string; title?: string; poster?: string };
    
    if (verifyData.status === "success" && verifyData.fileUrl) {
      return {
        sources: [{
          quality: "Auto",
          url: verifyData.fileUrl,
          provider: "videonode.de (p2p/playcdn)",
          type: "hls-direct", // CORS-open, browser plays via hls.js
        }],
        subtitles: [],
      };
    }
    throw new Error(`playcdn verify failed: ${verifyData.status || "unknown"}`);
  }
  
  // For cast host → would need PoW + ECDSA + AES-GCM (see solve-cast-full.ts)
  // For now, return empty — cast resolver is implemented in solve-cast-full.ts
  // but not yet integrated into the Worker (requires WebCrypto which Workers support)
  if (host === "cast") {
    // TODO: implement cast flow (PoW + ECDSA + AES-GCM decryption)
    // The full implementation is in /home/z/videonode-re/solve-cast-full.ts
    throw new Error("cast host not yet implemented in Worker (use p2p)");
  }
  
  // For hydrax host → would need SoTrym decryption (heavily obfuscated)
  if (host === "hydrax") {
    throw new Error("hydrax host not yet implemented (GCS billing broken)");
  }
  
  return { sources: [], subtitles: [] };
}

