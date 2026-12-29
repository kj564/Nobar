// ─────────────────────────────────────────────────────────────────────
// Nobar Proxy — ALL-IN-ONE non-Cloudflare backend (Bun)
//
// Why this exists:
//   The CF Worker (nobar-cdn-proxy) does vidlink + lk21 + MP4 proxy, but
//   Cloudflare's egress IPs are publicly known and get blocked/rate-limited:
//     - lk21 rate-limits CF IPs (403 after ~4 rapid requests)
//     - bcdnxw blocks CF IPs outright (427)
//     - mzfi detects CF→CF (429 token failed)
//   This bundle runs the SAME resolver logic on a NON-CF host (Hugging Face
//   Spaces / Render / Koyeb / Oracle VPS / home server), where none of those
//   blocks apply.
//
// Endpoints (interface-compatible with the Worker):
//   GET /health                      → { ok, service }
//   GET /lk21/search?q={query}       → { results: [{slug, title, url}] }
//   GET /lk21/resolve?title=&year=&kind= → { sources: [...], subtitles: [] }
//   GET /mp4?url={encoded_mp4_url}   → streams MP4 with correct headers (206)
//   GET /mzfi/resolve?title=&year=&kind=&season=&episode=
//                                    → full hakunaymatata resolver (v1+v2)
//   GET /mzfi/health                 → mzfi token/session diagnostics
//   GET /subtitle?url={srt_or_vtt}   → SRT→VTT converter w/ mzfi Referer
//
// mzfi (hakunaymatata) resolver — reverse-engineered from the mzfi SPA
// bundle (playerDataService.8510aa4b.js, RE'd 2026-12-06):
//   - play gate is /wefeed-h5api-bff/subject/play/v2 with a crypto session:
//       1. POST /play/crypto/session {v:1, client_public_key} (ECDH P-256)
//          → {kid, salt, server_public_key, expires_at, server_time}
//          → HKDF(["wefeed-play",1,kid,site])       = AES-256-GCM key
//          → HKDF(["wefeed-play-sign",1,kid,site])  = HMAC-SHA256 key
//       2. GET /subject/play/v2?...  + X-Play-* HMAC signature headers
//          (canonical = "wefeed-play-sign-v1" + sorted len-prefixed params)
//       3. response {data:{iv, ciphertext}} → AES-GCM decrypt = play JSON
//   - server binds the session to site+IP: Origin AND Referer must be
//     mzfi.me (browser cross-origin calls get SITE_MISMATCH — Origin is
//     unforgable from JS). Server-side (here) we can send both → works.
//   - responses may be geo-locked ("find no content" / hasResource:false
//     in e.g. HK) — the endpoint then returns sources:[] + error, and the
//     client falls back to vidlink/lk21 as usual.
//
// MP4 header policy (mirrors the Worker):
//   bcdn.   → NO User-Agent (bcdn 428's browser UA; 206's no UA)
//   bcdnxw. → Mozilla UA + Referer: mzfi.me (anti-leech)
//   other   → browser-ish UA, no Referer
//
// lk21 cache: in-memory Map, 5h TTL (JWT TTL is 6h). Only successes cached.
// mzfi cache: in-memory Map, 5h TTL, only successes (streams valid ~6h).
//
// Deploy: see Dockerfile + README.md (Hugging Face Spaces primary).
// ─────────────────────────────────────────────────────────────────────

const PORT = Number(process.env.PORT || 3005);

const LK21_BASE = "https://lk21official.fun";
const PUTARIN_BIZ = "https://putarin.biz";
// putarin.xyz and puterin.biz are also matched by the embed regex below;
// the base domain is taken from the iframe URL itself.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Content-Type, Authorization, X-YTM-Cookie, X-YTM-AuthUser",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type",
};

// Browser-ish UA for lk21/putarin — WordPress expects HTML requests with a
// normal UA + no foreign Origin/Referer (foreign Origin → 403 or empty).
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36";

const LK21_HEADERS = {
  "User-Agent": BROWSER_UA,
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
};

// ─── Generic in-memory caches ─────────────────────────────────────────
interface CacheEntry {
  data: unknown;
  expires: number;
}
const lk21Cache = new Map<string, CacheEntry>();
const LK21_CACHE_TTL_MS = 5 * 60 * 60 * 1000; // 5 hours (JWT TTL 6h)
const mzfiCache = new Map<string, CacheEntry>();
const MZFI_CACHE_TTL_MS = 5 * 60 * 60 * 1000; // 5 hours (streams valid ~6h)
const MZFI_NEGATIVE_TTL_MS = 10 * 60 * 1000; // geo/region failures: retry in 10 min

// ─── lk21 helpers ─────────────────────────────────────────────────────
async function lk21FetchText(targetUrl: string, referer?: string): Promise<string> {
  // ONE retry (3s) on 403 only — a hard-limited IP won't recover by retrying.
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(targetUrl, {
      headers: referer ? { ...LK21_HEADERS, Referer: referer } : LK21_HEADERS,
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

function b64ToBytes(s: string): Uint8Array {
  const clean = s.replace(/\\\//g, "/").replace(/-/g, "+").replace(/_/g, "/");
  const b = atob(clean);
  const u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return u;
}

function hexToBytes(s: string): Uint8Array {
  const u = new Uint8Array(s.length >> 1);
  for (let i = 0; i < u.length; i++) {
    u[i] = parseInt(s.substr(i << 1, 2), 16);
  }
  return u;
}

// ─── Step 1: Search lk21 → array of {slug, title, url} ────────────────
async function lk21Search(query: string): Promise<Array<{ slug: string; title: string; url: string }>> {
  const html = await lk21FetchText(`${LK21_BASE}/?s=${encodeURIComponent(query)}`);
  const results: Array<{ slug: string; title: string; url: string }> = [];
  const seen = new Set<string>();

  const re = /href="https:\/\/lk21official\.fun\/([^"/]+)\/"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const slug = m[1];
    if (seen.has(slug)) continue;
    if (
      /^(wp-json|wp-admin|wp-content|wp-includes|wp-login|feed|rss|search|page|category|tag|abjad|genre|country|year|populer|latest|rating|release|most-commented|top-movie-today|quality|series-terbaru|film-terbaru)$/i.test(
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

// ─── Step 2: Detail page → putarin/puterin embed code + base domain ───
async function lk21ExtractPutarinCode(movieUrl: string): Promise<{ code: string; base: string } | null> {
  const html = await lk21FetchText(movieUrl, LK21_BASE + "/");
  // <iframe src="https://putarin.{biz|xyz}/e/{code}"> — also puterin.biz
  // (third domain, same player software + same __PX encryption).
  const m = html.match(
    /src="(https?:\/\/(?:putarin\.(?:biz|xyz)|puterin\.biz)\/e\/([A-Za-z0-9_-]+))"/
  );
  if (!m) return null;
  const base = m[1].match(/https?:\/\/[^/]+/)?.[0] || PUTARIN_BIZ;
  return { code: m[2], base };
}

// ─── Step 3: putarin embed → __PX blob {n, d} ─────────────────────────
async function lk21ExtractPXBlob(code: string, base: string): Promise<{ n: string; d: string }> {
  const html = await lk21FetchText(`${base}/e/${code}`, `${base}/`);
  const m = html.match(/window\.__PX\s*=\s*(\{"n":"([^"]+)","d":"([^"]+)","v":"[^"]*"\})/);
  if (!m) throw new Error("Could not parse __PX from putarin page");
  return { n: m[2], d: m[3] };
}

// ─── Step 4: AES-256 key from /api/pk ─────────────────────────────────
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

// ─── Step 5: AES-256-GCM decrypt → player config ──────────────────────
async function lk21DecryptPlayer(
  px: { n: string; d: string },
  base: string
): Promise<{ file: string; type: string }> {
  const keyHex = await lk21FetchPk(px.n, base);
  const raw = b64ToBytes(px.d);
  const iv = raw.slice(0, 12);
  const ct = raw.slice(12);
  const keyBytes = hexToBytes(keyHex);

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-GCM" },
    false,
    ["decrypt"]
  );
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, cryptoKey, ct);
  return JSON.parse(new TextDecoder().decode(pt));
}

// ─── Full pipeline: title → playable HLS URL ──────────────────────────
async function lk21Resolve(
  title: string,
  year?: string,
  kind: "movie" | "tv" = "movie",
  season = 1,
  episode = 1
): Promise<{
  sources: Array<{ quality: string; url: string; provider: string; type: string }>;
  subtitles: Array<{ language: string; url: string }>;
}> {
  // Overall time budget: fail fast (client timeout is 20s).
  const deadline = Date.now() + 12000;
  const pastDeadline = () => Date.now() > deadline;

  // Query variants: original + without "The" prefix (lk21 drops articles).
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

  // Fallback: search returned 0 (rate-limited IP) → construct the slug
  // directly from the title + year and verify the page has a putarin embed.
  if (results.length === 0 && !pastDeadline()) {
    const slugGuess = title
      .toLowerCase()
      .replace(/[''`]/g, "")
      .replace(/[:;,\(\)\.\!\?]/g, "")
      .replace(/&/g, "and")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, "");
    const guesses = year ? [slugGuess, `${slugGuess}-${year}`] : [slugGuess];
    for (const slug of guesses) {
      if (pastDeadline()) break;
      const directUrl = `${LK21_BASE}/${slug}/`;
      try {
        const checkRes = await fetch(directUrl, {
          headers: LK21_HEADERS,
          signal: AbortSignal.timeout(5000),
        });
        if (checkRes.ok) {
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

  if (results.length === 0) return { sources: [], subtitles: [] };

  // Score + pick the best match (exact > prefix > contains; year boost).
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const wantNorm = norm(title);
  let best: { slug: string; title: string; url: string } | null = null;
  let bestScore = 0;
  for (const r of results) {
    const slugNorm = norm(r.slug);
    let score = 0;
    if (slugNorm === wantNorm) score = 100;
    else if (slugNorm.startsWith(wantNorm) || wantNorm.startsWith(slugNorm)) score = 80;
    else if (slugNorm.includes(wantNorm) || wantNorm.includes(slugNorm)) score = 60;
    if (year && slugNorm.endsWith(norm(year))) score += 10;
    if (score > bestScore) {
      bestScore = score;
      best = r;
    }
  }
  if (kind !== "tv" && (!best || bestScore < 60)) return { sources: [], subtitles: [] };
  if (kind === "movie" && year && Number(year) > new Date().getFullYear()) {
    return { sources: [], subtitles: [] }; // unreleased: any match is fake
  }
  if (kind === "movie" && year && best) {
    const ym = best.slug.match(/(19|20)\d{2}$/);
    if (ym && Math.abs(Number(ym[0]) - Number(year)) > 1) return { sources: [], subtitles: [] };
  }

  // TV: episode pages are deterministic — /nonton/{slug}-s{S}e{E}/
  // (verified live 2026-12-18, same putarin/puterin pipeline as movies).
  // TV: search ranking can pick a wrong series ("Breaking Bad" →
  // "raygun-breaking-badly"), so probe episode URLs from the plain title
  // slug first, then every search candidate, until one has an embed.
  let putarin: { code: string; base: string } | null = null;
  if (kind === "tv") {
    const titleSlug = title.toLowerCase().replace(/[''`]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const bases = [titleSlug, ...results.map((r) => r.slug.replace(/-s\d+e\d+$/i, ""))];
    for (const b of [...new Set(bases)]) {
      if (pastDeadline()) break;
      try {
        putarin = await lk21ExtractPutarinCode(`${LK21_BASE}/nonton/${b}-s${season}e${episode}/`);
        if (putarin) break;
      } catch { /* 404 → next candidate */ }
    }
    if (!putarin) return { sources: [], subtitles: [] };
  } else {
    putarin = await lk21ExtractPutarinCode(best.url);
  }
  if (!putarin) return { sources: [], subtitles: [] };

  const px = await lk21ExtractPXBlob(putarin.code, putarin.base);
  const player = await lk21DecryptPlayer(px, putarin.base);

  let hlsUrl = player.file;
  if (hlsUrl.startsWith("/")) hlsUrl = putarin.base + hlsUrl;

  return {
    sources: [
      {
        quality: "Auto",
        url: hlsUrl,
        provider: `lk21 (putarin.${putarin.base.includes(".xyz") ? "xyz" : "biz"})`,
        type: "hls-direct",
      },
    ],
    subtitles: [],
  };
}

// ─── MP4 proxy: bcdn/bcdnxw with per-CDN headers ──────────────────────
// bcdn.   → NO UA (bcdn 428's browser UA)
// bcdnxw. → Mozilla UA + Referer: mzfi.me (anti-leech) — works only from
//           non-CF IPs, which is exactly where this service runs.
async function handleMp4(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const targetUrl = url.searchParams.get("url");
  if (!targetUrl) {
    return new Response("Usage: /mp4?url={encoded_mp4_url}", { status: 400, headers: CORS });
  }
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return new Response("Invalid url parameter", { status: 400, headers: CORS });
  }
  const host = parsed.hostname;
  // Quota guard: only hakunaymatata CDN hosts may flow through Vercel.
  if (!/^(bcdnxw|bcdn)\.hakunaymatata\.com$/.test(host) && host !== "www.fzmovies.cms" && host !== "fzmovies.cms" && host !== "ailok.pe") {
    return Response.json({ error: "host not allowed" }, { status: 403, headers: CORS });
  }
  const h: Record<string, string> = { Accept: "*/*" };

  const refParam = url.searchParams.get("ref");
  if (refParam === "filmboom") {
    h["User-Agent"] = BROWSER_UA;
    h["Referer"] = "https://filmboom.top/";
    h["Origin"] = "https://filmboom.top";
  } else if (host.includes("fzmovies")) {
    h["User-Agent"] = BROWSER_UA;
    h["Referer"] = "https://vidlink.pro/";
  } else if (host.startsWith("bcdnxw.")) {
    h["User-Agent"] = BROWSER_UA;
    h["Referer"] = "https://mzfi.me/";
    h["Origin"] = "https://mzfi.me";
  } else if (host.startsWith("bcdn.")) {
    // NO User-Agent on purpose.
  } else if (host.includes("hakunaymatata.com") || host.includes("aoneroom.com")) {
    // Other hakunaymatata-family CDNs (captions, images) — mzfi Referer.
    h["User-Agent"] = BROWSER_UA;
    h["Referer"] = "https://mzfi.me/";
  } else {
    h["User-Agent"] = BROWSER_UA;
  }

  const range = req.headers.get("range");
  if (range) h["Range"] = range;

  try {
    const res = await fetch(targetUrl, { headers: h, redirect: "follow" });
    const rh: Record<string, string> = {
      ...CORS,
      "Cache-Control": "private, no-store",
    };
    for (const k of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      const v = res.headers.get(k);
      if (v) rh[k] = v;
    }
    return new Response(res.body, { status: res.status, headers: rh });
  } catch (e) {
    return new Response(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }), {
      status: 502,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
}

// ════════════════════════════════════════════════════════════════════
// mzfi (hakunaymatata) resolver — full RE implementation
// ════════════════════════════════════════════════════════════════════
// Flow (mirrors the mzfi SPA exactly):
//   1. GET /wefeed-h5api-bff/home?page=1 → token from x-user header
//   2. POST /wefeed-h5api-bff/subject/search → find subject (per-season
//      entries for TV: "Title S5"; combined entries: "Title S1-S7")
//   3. GET /wefeed-h5api-bff/subject/play (v1, signed-headersless first)
//      → if hasResource:false → play/v2 with crypto session
//   4. streams[].url = bcdnxw MP4 (browser + SW Referer plays it direct);
//      hls[].url = HLS manifest; dash ignored (DASH player unsupported).
//   5. GET /wefeed-h5api-bff/subject/caption?format=MP4&id={streamId}
//      → {captions:[{lanName,url}]} → SRT→VTT via /subtitle proxy.

// mzfi.me is only a static player domain; the real BFF is aoneroom
// (Alibaba Cloud, not behind enacdn — avoids the CF-IP 429 entirely).
const MZFI_API = "https://h5-api.aoneroom.com";
let mzfiPlayerOrigin = "https://mzfi.me";
let mzfiPlayerOriginAt = 0;
async function mzfiOrigin(): Promise<string> {
  if (Date.now() - mzfiPlayerOriginAt < 5 * 60 * 1000) return mzfiPlayerOrigin;
  mzfiPlayerOriginAt = Date.now();
  try {
    const res = await fetch(`${MZFI_API}/wefeed-h5api-bff/media-player/get-domain`, {
      headers: MZFI_HEADERS, signal: AbortSignal.timeout(8000),
    });
    const env: any = await res.json().catch(() => null);
    const d = String(env?.data || "").replace(/\/$/, "");
    if (/^https:\/\/[a-z0-9.-]+$/i.test(d)) mzfiPlayerOrigin = d;
  } catch { /* keep last known */ }
  return mzfiPlayerOrigin;
}

const MZFI_HEADERS = {
  "User-Agent": BROWSER_UA,
  "Accept": "application/json",
  "X-No-High-Risk-Restrict": "0",
  "x-request-lang": "en",
  "X-Client-Info": JSON.stringify({ timezone: "Asia/Jakarta" }),
  "X-Source": "mzfi",
  "X-Vip-Restrict": "0",
};

// mzfi.me returns ACAO:* — plain server-side fetch works, authenticated
// with the Bearer token alone.
function mzfiReferer(detailPath: string, subjectId: string, origin = mzfiPlayerOrigin): string {
  return `${origin}/spa/videoPlayPage/movies/${detailPath}?id=${subjectId}`;
}
// Alternate MovieBox frontends on the same aoneroom catalog (REA
// 2026-12-28: movieboxonline/filmboom/movieboxpro/123movienow all serve
// bcdnxw hakunaymatata streams; token+search+play accept their Origin).
// Used as site-identity fallback when the mzfi site returns promo-only
// or no resource — correlated catalog, but independent site gating.
const MZFI_ALT_ORIGINS = ["https://movieboxonline.org", "https://filmboom.top", "https://movieboxpro.io"];

async function mzfiGetToken(originOverride?: string): Promise<string | null> {
  const origin = originOverride || (await mzfiOrigin());
  const res = await fetch(`${MZFI_API}/wefeed-h5api-bff/home?page=1`, {
    headers: { ...MZFI_HEADERS, Origin: origin, Referer: `${origin}/` },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) return null;
  const xUser = res.headers.get("x-user") || "";
  return (xUser.match(/"token":"([^"]+)"/) || [])[1] || null;
}

// ─── base64url helpers (same encoding as the SPA) ─────────────────────
const mzEnc = new TextEncoder();
const mzDec = new TextDecoder();

function mzB64urlEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function mzB64urlDecode(s: string): Uint8Array {
  const t = s.replaceAll("-", "+").replaceAll("_", "/");
  const bin = atob(t + "=".repeat((4 - (t.length % 4)) % 4));
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

const mzInfoBytes = (arr: unknown[]) => mzEnc.encode(JSON.stringify(arr));

function mzU32be(n: number): Uint8Array {
  const t = new Uint8Array(4);
  new DataView(t.buffer).setUint32(0, n, false);
  return t;
}

function mzLenPrefixed(s: string): Uint8Array {
  const b = mzEnc.encode(s);
  const out = new Uint8Array(4 + b.length);
  out.set(mzU32be(b.length), 0);
  out.set(b, 4);
  return out;
}

function mzConcat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// canonical bytes for the X-Play-Signature HMAC (SPA cs() function)
function mzCanonical(urlStr: string, kid: string, requestId: string, version: string, timestamp: string): Uint8Array {
  const u = new URL(urlStr);
  const params: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const pair of u.search.slice(1).split("&")) {
    if (!pair) continue;
    if (pair.includes(";")) throw new Error("INVALID_SIGN_QUERY");
    const eq = pair.indexOf("=");
    const k = decodeURIComponent(eq < 0 ? pair : pair.slice(0, eq));
    const v = decodeURIComponent(eq < 0 ? "" : pair.slice(eq + 1));
    if (!/^[\x21-\x7e]+$/.test(k) || seen.has(k)) throw new Error("INVALID_SIGN_QUERY");
    seen.add(k);
    params.push([k, v]);
  }
  params.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return mzConcat([
    mzEnc.encode("wefeed-play-sign-v1"),
    mzU32be(params.length),
    ...params.flatMap(([k, v]) => [mzLenPrefixed(k), mzLenPrefixed(v)]),
    mzLenPrefixed(kid),
    mzLenPrefixed(requestId),
    mzLenPrefixed(version),
    mzLenPrefixed(timestamp),
  ]);
}

// ─── crypto session (kid + AES key + HMAC key), cached until expiry ───
interface MzfiSession {
  mode: string;
  kid: string;
  site: string;
  expiresAt: number; // ms epoch
  serverTimeOffsetMs: number;
  aesKey: CryptoKey | null;
  hmacKey: CryptoKey | null;
}

let mzfiSession: MzfiSession | null = null;
let mzfiSessionPending: Promise<MzfiSession> | null = null;

async function mzfiNegotiate(): Promise<MzfiSession> {
  if (mzfiSession && mzfiSession.expiresAt > Date.now() + 30000) return mzfiSession;
  if (mzfiSessionPending) return mzfiSessionPending;

  mzfiSessionPending = (async () => {
    const kp = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    const clientPub = mzB64urlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)));

    const res = await fetch(`${MZFI_API}/wefeed-h5api-bff/play/crypto/session`, {
      method: "POST",
      // Server derives the crypto "site" from Origin/Referer — both must be
      // mzfi.me (SITE_MISMATCH otherwise). Only possible server-side.
      headers: { ...MZFI_HEADERS, "Content-Type": "application/json", Referer: `${mzfiPlayerOrigin}/`, Origin: mzfiPlayerOrigin },
      body: JSON.stringify({ v: 1, client_public_key: clientPub }),
      signal: AbortSignal.timeout(10000),
    });
    const env: any = await res.json().catch(() => null);
    if (!env || env.code !== 0) {
      throw new Error(`mzfi session failed: HTTP ${res.status} ${env?.reason || env?.message || ""}`);
    }
    if (env.mode === "plaintext") {
      mzfiSession = {
        mode: "plaintext", kid: "", site: mzfiPlayerOrigin.replace("https://", ""),
        expiresAt: Number.MAX_SAFE_INTEGER, serverTimeOffsetMs: 0,
        aesKey: null, hmacKey: null,
      };
      return mzfiSession;
    }
    const c = env.crypto;
    if (!c || c.status !== "ok") throw new Error(`mzfi session crypto status: ${JSON.stringify(c).slice(0, 150)}`);

    const serverPub = await crypto.subtle.importKey(
      "raw", mzB64urlDecode(c.server_public_key), { name: "ECDH", namedCurve: "P-256" }, false, []
    );
    const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: serverPub }, kp.privateKey, 256);
    const hk = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
    const aesKey = await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: mzB64urlDecode(c.salt), info: mzInfoBytes(["wefeed-play", 1, c.kid, c.site]) },
      hk, { name: "AES-GCM", length: 256 }, false, ["decrypt"]
    );
    const hmacKey = await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: mzB64urlDecode(c.salt), info: mzInfoBytes(["wefeed-play-sign", 1, c.kid, c.site]) },
      hk, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
    );
    const serverTime = Number(c.server_time) || Math.floor(Date.now() / 1000);
    mzfiSession = {
      mode: env.mode, kid: c.kid, site: c.site,
      expiresAt: (Number(c.expires_at) || serverTime + 3600) * 1000,
      serverTimeOffsetMs: serverTime * 1000 - Date.now(),
      aesKey, hmacKey,
    };
    return mzfiSession;
  })();

  try {
    return await mzfiSessionPending;
  } finally {
    mzfiSessionPending = null;
  }
}

// ─── play: v1 (plain) first, v2 (signed+encrypted) fallback ───────────
async function mzfiPlay(
  token: string,
  subjectId: string,
  se: string,
  ep: string,
  detailPath: string,
  originOverride?: string
): Promise<{ data: any; via: string }> {
  const playOrigin = originOverride || mzfiPlayerOrigin;
  const referer = mzfiReferer(detailPath, subjectId, playOrigin);
  const baseHeaders = {
    ...MZFI_HEADERS,
    Authorization: `Bearer ${token}`,
    Referer: referer,
    Origin: playOrigin,
  };

  // ── v1: plain endpoint. Two codec combos (verified 2026-12-18):
  //    hevc=1&streamSignType=0 → 360/480/2160 HEVC (4K!)
  //    hevc=0&streamSignType=1 → 1080 H.264 + DASH
  //    Merge both so the player offers 2160 HEVC *and* 1080 H.264.
  const v1Combo = async (sst: string, hevc: string) => {
    const u =
      `${MZFI_API}/wefeed-h5api-bff/subject/play?subjectId=${subjectId}&se=${encodeURIComponent(se)}&ep=${encodeURIComponent(ep)}` +
      `&detailPath=${encodeURIComponent(detailPath)}&streamSignType=${sst}&supportCodecs%5Bhevc%5D=${hevc}&supportCodecs%5Bh264%5D=1`;
    const res = await fetch(u, { headers: baseHeaders, signal: AbortSignal.timeout(10000) });
    const env: any = await res.json().catch(() => null);
    const d = env?.data;
    return d && env.code === 0 && d.hasResource === true && ((d.streams || []).length > 0 || (d.hls || []).length > 0) ? d : null;
  };
  try {
    const [hevcData, h264Data] = await Promise.all([
      v1Combo("0", "1").catch(() => null),
      v1Combo("1", "0").catch(() => null),
    ]);
    const primary = h264Data || hevcData;
    if (primary) {
      const seen = new Set<string>();
      const streams = [...(hevcData?.streams || []), ...(h264Data?.streams || [])].filter((x: any) => {
        const k = `${x.resolutions}|${x.codecName || ""}|${x.url}`;
        if (!x.url || seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      return { data: { ...primary, streams }, via: hevcData && h264Data ? "v1+4k" : "v1" };
    }
  } catch {
    // fall through to v2
  }

  // ── v2: crypto session + HMAC signature + AES-GCM response decrypt.
  if (originOverride) return { data: { hasResource: false }, via: "alt-v1-empty" };
  const session = await mzfiNegotiate();
  const qs = new URLSearchParams({
    subjectId,
    se: String(se ?? "0"),
    ep: String(ep ?? "0"),
    detailPath,
    streamSignType: "0",
    "supportCodecs[hevc]": "1",
    "supportCodecs[h264]": "1",
  });
  const playUrl = `${MZFI_API}/wefeed-h5api-bff/subject/play/v2?${qs.toString()}`;
  const headers: Record<string, string> = { ...baseHeaders };

  if (session.mode !== "plaintext" && session.hmacKey) {
    const requestId = mzB64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
    const timestamp = String(Math.floor((Date.now() + session.serverTimeOffsetMs) / 1000));
    const sig = await crypto.subtle.sign("HMAC", session.hmacKey, mzCanonical(playUrl, session.kid, requestId, "1", timestamp));
    headers["X-Play-Key-Id"] = session.kid;
    headers["X-Play-Request-Id"] = requestId;
    headers["X-Play-Sign-Version"] = "1";
    headers["X-Play-Timestamp"] = timestamp;
    headers["X-Play-Signature"] = mzB64urlEncode(new Uint8Array(sig));
  }

  const res = await fetch(playUrl, { headers, signal: AbortSignal.timeout(12000) });
  const env: any = await res.json().catch(() => null);
  if (!env || env.code !== 0) {
    throw new Error(`mzfi play v2: HTTP ${res.status} ${env?.reason || env?.message || ""}`);
  }
  const d = env.data;
  if (session.mode === "plaintext" || !session.aesKey) return { data: d, via: "v2-plaintext" };

  if (d.v !== 1 || d.kid !== session.kid || d.request_id === undefined || !d.ciphertext) {
    // Server answered in plain JSON (some regions) — use as-is.
    if (d.hasResource !== undefined) return { data: d, via: "v2-plain-json" };
    throw new Error("mzfi play v2: unexpected payload shape");
  }
  const pt = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: mzB64urlDecode(d.iv),
      additionalData: mzInfoBytes([1, session.kid, session.site, d.request_id]),
      tagLength: 128,
    },
    session.aesKey,
    mzB64urlDecode(d.ciphertext)
  );
  return { data: JSON.parse(mzDec.decode(pt)), via: "v2" };
}

// ─── captions: /subject/caption → [{language, srtUrl}] ────────────────
async function mzfiCaptions(
  token: string,
  subjectId: string,
  detailPath: string,
  streamId: string
): Promise<Array<{ lanName: string; url: string }>> {
  const url =
    `${MZFI_API}/wefeed-h5api-bff/subject/caption?format=MP4&id=${encodeURIComponent(streamId)}` +
    `&subjectId=${encodeURIComponent(subjectId)}&detailPath=${encodeURIComponent(detailPath)}`;
  try {
    const res = await fetch(url, {
      headers: {
        ...MZFI_HEADERS,
        Authorization: `Bearer ${token}`,
        Referer: mzfiReferer(detailPath, subjectId),
        Origin: mzfiPlayerOrigin,
      },
      signal: AbortSignal.timeout(10000),
    });
    const env: any = await res.json().catch(() => null);
    const caps = env?.data?.captions || [];
    return caps.filter((c: any) => c?.url);
  } catch {
    return [];
  }
}

// ─── search: exact normalized match + season entries ──────────────────
function mzfiNormTitle(s: string): string {
  return s
    .toLowerCase()
    .replace(/\[[^\]]*\]|\([^)]*\)/g, "")
    .replace(/[^a-z0-9]/g, "")
    .replace(/(19|20)\d{2}$/, "");
}

async function mzfiSearch(
  token: string,
  keyword: string
): Promise<Array<{ subjectId: string; detailPath: string; title: string; subjectType: number; releaseYear: number; durationSec: number; releaseTs: number }>> {
  const res = await fetch(`${MZFI_API}/wefeed-h5api-bff/subject/search`, {
    method: "POST",
    headers: { ...MZFI_HEADERS, Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: mzfiPlayerOrigin },
    body: JSON.stringify({ keyword, page: 1, perPage: 10 }),
    signal: AbortSignal.timeout(12000),
  });
  const data: any = await res.json().catch(() => null);
  const items = data?.data?.items || [];
  return items.map((i: any) => ({
    subjectId: String(i.subjectId),
    detailPath: String(i.detailPath || ""),
    title: String(i.title || ""),
    subjectType: Number(i.subjectType || 1),
    releaseYear: Number(String(i.releaseDate || "").slice(0, 4)) || 0,
    durationSec: Number(i.duration) || 0,
    releaseTs: Date.parse(String(i.releaseDate || "")) || 0,
  }));
}

// SE/EP candidate ladder per entry type (SPA defaults curSe=0, curEp=0;
// season picked via se — exact base unknown → probe the most likely first).
function mzfiSeEpCandidates(entryTitle: string, kind: "movie" | "tv", season: number, episode: number): Array<[string, string]> {
  if (kind === "movie") return [["0", "0"]];
  const seasonMatch = entryTitle.match(/S(\d+)\s*$/i); // "Title S5"
  const rangeMatch = entryTitle.match(/S(\d+)\s*-\s*S(\d+)/i); // "Title S1-S7"
  const ep = String(episode);
  const epPrev = String(Math.max(0, episode - 1));
  if (seasonMatch) {
    const n = Number(seasonMatch[1]);
    return [
      ["0", ep],
      ["0", epPrev],
      [String(n), ep],
      [String(Math.max(0, n - 1)), epPrev],
    ];
  }
  if (rangeMatch) {
    const lo = Number(rangeMatch[1]);
    const n = Number(rangeMatch[2]);
    const cands: Array<[string, string]> = [];
    for (const se of [String(Math.max(0, season - lo)), String(season), String(Math.max(0, n - 1)), "0"]) {
      cands.push([se, ep]);
    }
    return cands;
  }
  return [
    ["0", ep],
    [String(Math.max(0, season - 1)), epPrev],
  ];
}

// ─── full resolver ─────────────────────────────────────────────────────
export interface MzfiSource {
  quality: string;
  url: string;
  provider: string;
  type: string;
}

async function mzfiResolveInner(opts: {
  title: string;
  year?: string;
  kind: "movie" | "tv";
  season: number;
  episode: number;
  runtimeMin?: number;
}): Promise<{ sources: MzfiSource[]; subtitles: Array<{ language: string; url: string }>; via: string; note?: string }> {
  const { title, year, kind, season, episode, runtimeMin } = opts;
  const deadline = Date.now() + 20000;

  const token = await mzfiGetToken();
  if (!token) throw new Error("mzfi token failed");

  // Search variants: plain title; for TV also "Title S{n}" (mzfi indexes
  // per-season entries like "Breaking Bad S5").
  const searchVariants = kind === "tv" && season >= 1 ? [title, `${title} S${season}`] : [title];
  let entries: Awaited<ReturnType<typeof mzfiSearch>> = [];
  for (const kw of searchVariants) {
    if (Date.now() > deadline) break;
    try {
      const found = await mzfiSearch(token, kw);
      if (found.length > 0) {
        entries = found;
        break;
      }
    } catch {
      // next variant
    }
  }
  if (entries.length === 0) return { sources: [], subtitles: [], via: "-", note: "not found in mzfi" };

  // Pick best entry: exact normalized match; TV prefers the requested
  // season ("S5" single entry > "S1-S7" range > plain).
  const wantNorm = mzfiNormTitle(title);
  const seasonNum = kind === "tv" ? season : 0;
  let best: (typeof entries)[number] | null = null;
  let bestScore = 0;
  for (const e of entries) {
    const t = e.title;
    const tNorm = mzfiNormTitle(t.replace(/S\d+\s*(-\s*S\d+)?\s*$/i, ""));
    let score = 0;
    if (tNorm === wantNorm) score = 100;
    else if (tNorm.startsWith(wantNorm) || wantNorm.startsWith(tNorm)) score = 70;
    else if (tNorm.includes(wantNorm) || wantNorm.includes(tNorm)) score = 60;
    if (score > 0 && kind === "tv") {
      const sm = t.match(/S(\d+)\s*$/i);
      const rm = t.match(/S(\d+)\s*-\s*S(\d+)/i);
      if (sm && Number(sm[1]) === seasonNum) score += 30;
      else if (rm && seasonNum >= Number(rm[1]) && seasonNum <= Number(rm[2])) score += 20;
      else if (!sm && !rm) score += 5;
    }
    // Year + duration verification (search items carry releaseDate and
    // duration seconds). Same-title remakes and unreleased titles must
    // not match a different film: year conflict hard-rejects movies.
    if (score > 0 && kind === "movie") {
      // Fake/unreleased entries: future releaseDate or zero duration.
      if (e.releaseTs > Date.now()) score = 0;
      else if (!e.durationSec) score = 0;
    }
    if (score > 0 && kind === "movie" && year && e.releaseYear) {
      if (Math.abs(e.releaseYear - Number(year)) <= 1) score += 40;
      else score = 0;
    }
    if (score > 0 && runtimeMin && e.durationSec) {
      const wantSec = runtimeMin * 60;
      const tol = kind === "movie" ? Math.max(300, wantSec * 0.12) : Math.max(900, wantSec * 0.5);
      if (Math.abs(e.durationSec - wantSec) <= tol) score += 50;
      else if (kind === "movie") score = 0;
    }
    if (score > bestScore) {
      bestScore = score;
      best = e;
    }
  }
  if (!best || bestScore < 60) return { sources: [], subtitles: [], via: "-", note: "no title match" };

  // Probe the se/ep ladder until streams appear (each attempt is a cheap
  // signed GET with a reused crypto session).
  const ladder = mzfiSeEpCandidates(best.title, kind, season, episode).slice(0, 4);
  let lastData: any = null;
  let via = "-";
  for (const [se, ep] of ladder) {
    if (Date.now() > deadline) break;
    try {
      const { data, via: v } = await mzfiPlay(token, best.subjectId, se, ep, best.detailPath);
      lastData = data;
      via = v;
      if (data?.hasResource === true && ((data.streams || []).length > 0 || (data.hls || []).length > 0)) break;
    } catch (e: any) {
      lastData = { hasResource: false, error: String(e?.message || e).slice(0, 120) };
    }
  }

  const playable = (dd: any) =>
    dd?.hasResource === true &&
    [...(dd.streams || []), ...(dd.hls || [])].some(
      (x: any) => x.url && !(Number(x.resolutions) > 0 && Number(x.resolutions) < 144) && !/macdn\.aoneroom\.com\/other\//i.test(String(x.url))
    );
  if (!playable(lastData)) {
    for (const alt of MZFI_ALT_ORIGINS) {
      if (Date.now() > deadline) break;
      try {
        const altToken = await mzfiGetToken(alt);
        if (!altToken) continue;
        const { data, via: v } = await mzfiPlay(altToken, best.subjectId, ladder[0][0], ladder[0][1], best.detailPath, alt);
        if (playable(data)) { lastData = data; via = `${v}@${alt.replace("https://", "")}`; break; }
      } catch { /* next alt site */ }
    }
  }
  const d = lastData;
  if (!d || d.hasResource !== true) {
    const reason = d?.error || (d?.limited ? `limited (${d.limitedCode || "code?"})` : "no resource for this region/IP");
    return { sources: [], subtitles: [], via, note: reason };
  }

  const sources: MzfiSource[] = [];
  for (const s of d.streams || []) {
    // Keep both codecs (tested 2026-12-18: neither plays raw — bcdnxw
    // Referer gate is the blocker, not codec). Drop sub-2160 HEVC
    // duplicates so error recovery does not cycle needlessly.
    if (/hevc/i.test(String(s.codecName || "")) && Number(s.resolutions) < 2160) continue;
    // MovieBox "app update" promo placeholder (2026-12-25, Spider-Verse):
    // real entry metadata passes year/duration, but play returns a single
    // 1p stream on macdn.aoneroom.com/other/*.mp4 (~23s promo). Reject
    // sub-144p and /other/ promo streams so chain falls through to lk21.
    if (Number(s.resolutions) > 0 && Number(s.resolutions) < 144) continue;
    if (/macdn\.aoneroom\.com\/other\//i.test(String(s.url || ""))) continue;
    if (/app\s*update|moviebox/i.test(String(s.title || s.name || ""))) continue;
    if (s.url) {
      sources.push({
        quality: `${s.resolutions || s.id || "auto"}p${s.codecName ? " " + String(s.codecName).toUpperCase() : ""}`,
        url: s.url, // raw bcdnxw URL — browser + SW Referer:mzfi.me plays it direct
        provider: "mzfi (bcdnxw)",
        type: "mp4",
      });
    }
  }
  for (const h of d.hls || []) {
    if (Number(h.resolutions) > 0 && Number(h.resolutions) < 144) continue;
    if (/macdn\.aoneroom\.com\/other\//i.test(String(h.url || ""))) continue;
    if (h.url) {
      sources.push({
        quality: h.resolutions ? `${h.resolutions}p` : "Auto",
        url: h.url,
        provider: "mzfi (hls)",
        type: "hls-direct",
      });
    }
  }
  if (sources.length === 0) return { sources: [], subtitles: [], via, note: "hasResource but no playable streams" };

  // Captions → SRT→VTT via our /subtitle proxy (browsers need VTT).
  const subtitles: Array<{ language: string; url: string }> = [];
  try {
    const firstStreamId = String((d.streams || [])[0]?.id || "");
    if (firstStreamId) {
      for (const c of await mzfiCaptions(token, best.subjectId, best.detailPath, firstStreamId)) {
        const label = String(c.lanName || "Unknown");
        subtitles.push({
          language: label,
          url: `/subtitle?url=${encodeURIComponent(c.url)}`,
        });
      }
    }
  } catch {
    // captions are best-effort
  }

  return { sources, subtitles, via };
}

async function mzfiResolve(opts: {
  title: string;
  year?: string;
  kind: "movie" | "tv";
  season: number;
  episode: number;
  runtimeMin?: number;
}): Promise<{ sources: MzfiSource[]; subtitles: Array<{ language: string; url: string }>; via: string; note?: string; cached?: boolean }> {
  const key = `mzfi:${opts.kind}:${opts.title}:${opts.year || ""}:${opts.runtimeMin || ""}:${opts.kind === "tv" ? `${opts.season}x${opts.episode}` : "-"}`;
  const hit = mzfiCache.get(key);
  if (hit && hit.expires > Date.now()) {
    return { ...(hit.data as object), cached: true } as any;
  }
  try {
    const result = await mzfiResolveInner(opts);
    if (result.sources.length > 0) {
      mzfiCache.set(key, { data: result, expires: Date.now() + MZFI_CACHE_TTL_MS });
    } else {
      // Negative cache: geo-locked IP → same result in the next 10 min.
      mzfiCache.set(key, { data: result, expires: Date.now() + MZFI_NEGATIVE_TTL_MS });
    }
    return result;
  } catch (e) {
    return {
      sources: [],
      subtitles: [],
      via: "-",
      note: e instanceof Error ? e.message.slice(0, 150) : String(e),
    };
  }
}

// ─── SRT→VTT subtitle proxy (same behavior as Worker /subtitle) ───────
function srtToVtt(text: string): string {
  if (text.startsWith("WEBVTT")) return text;
  return "WEBVTT\n\n" + text.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
}

async function handleSubtitle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const targetUrl = url.searchParams.get("url");
  if (!targetUrl) {
    return Response.json({ error: "url parameter required" }, { status: 400, headers: CORS });
  }
  try {
    const res = await fetch(targetUrl, {
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "text/plain,*/*",
        Referer: "https://mzfi.me/",
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) {
      return Response.json({ error: `Subtitle fetch HTTP ${res.status}` }, { status: 502, headers: CORS });
    }
    let text = await res.text();
    if (!text.startsWith("WEBVTT")) {
      text = srtToVtt(text);
    }
    return new Response(text, {
      status: 200,
      headers: { ...CORS, "Content-Type": "text/vtt; charset=utf-8", "Cache-Control": "public, max-age=86400" },
    });
  } catch (e) {
    return Response.json(
      { error: "Subtitle proxy failed: " + (e instanceof Error ? e.message : String(e)) },
      { status: 502, headers: CORS }
    );
  }
}


// ─── vidlink.pro fallback (TMDB-id addressing, bcdnxw-only) ──────────
// Same MovieBox backend as mzfi, but deterministic per TMDB id (no title
// search misses). Only bcdnxw-hosted qualities are playable raw in the
// browser; fzmovies (anti-bot) and bcdn (rejects browser UA) are dropped.
import nacl from "tweetnacl";
const VIDLINK_KEY_HEX = "c75136c5668bbfe65a7ecad431a745db68b5f381555b38d8f6c699449cf11fcd";
const vidlinkCache = new Map<string, CacheEntry>();

function mintVidlinkToken(id: string): string {
  const key = hexToBytes(VIDLINK_KEY_HEX);
  const nonce = new Uint8Array(24);
  const idBytes = new TextEncoder().encode(id);
  const msg = new Uint8Array(idBytes.length + 8);
  msg.set(idBytes, 0);
  new DataView(msg.buffer).setUint32(idBytes.length + 4, Math.floor(Date.now() / 1000) + 5, false);
  const ct = nacl.secretbox(msg, nonce, key);
  const combined = new Uint8Array(24 + ct.length);
  combined.set(nonce, 0);
  combined.set(ct, 24);
  let bin = "";
  for (const b of combined) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function vidlinkResolve(tmdbId: string, kind: "movie" | "tv", season: number, episode: number) {
  const cacheKey = `vidlink:${kind}:${tmdbId}:${kind === "tv" ? `${season}x${episode}` : "-"}`;
  const hit = vidlinkCache.get(cacheKey);
  if (hit && hit.expires > Date.now()) return { ...(hit.data as object), cached: true } as any;

  const token = mintVidlinkToken(tmdbId);
  const apiPath = kind === "tv" ? `/api/b/tv/${token}/${season}/${episode}` : `/api/b/movie/${token}`;
  const res = await fetch(`https://vidlink.pro${apiPath}?multiLang=1`, {
    headers: { "User-Agent": BROWSER_UA, "X-Playback-Environment": "hls", Referer: "https://vidlink.pro/" },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`vidlink HTTP ${res.status}`);
  const data: any = await res.json().catch(() => null);
  const stream = data?.stream;
  const sources: Array<{ quality: string; url: string; provider: string; type: string; ref?: string }> = [];
  // HLS playlist (sbcdn/sacdn) with Edge-Cache-Cookie header auth:
  // browser cannot set Cookie cross-origin, so route via /hls proxy.
  if (stream?.playlist && stream?.deliveryType === "hls") {
    const ck = stream.playlistHeaders?.Cookie || stream.playlistHeaders?.cookie || "";
    const rf = stream.playlistHeaders?.Referer || stream.playlistHeaders?.referer || "";
    sources.push({
      quality: "Auto",
      url: `/hls/manifest?url=${encodeURIComponent(stream.playlist)}&ck=${encodeURIComponent(ck)}&ref=${encodeURIComponent(rf)}`,
      provider: "vidlink (hls)",
      type: "hls",
    });
  }
  // MP4 qualities. REA 2026-12-28 (vidlink bundle + live probes): the
  // "primary" catalog is NOT only hakunaymatata — qualities also land on
  // ailok.pe (flags:["cors-allowed"], requiresProxy:false, direct browser
  // playback intended) for titles mzfi serves promo-only (Spider-Verse,
  // John Wick 4, Top Gun Maverick). Dropping non-hakunaymatata hosts made
  // those resolve to sources:[] here AND on the CF Worker (CF egress gets
  // no ailok qualities at all — Vercel egress does). All quality keys often
  // point at ONE file (e.g. every key = the same 480P h265), so dedupe by
  // URL and label from the filename when it carries a resolution.
  // fzmovies.cms stays dropped: dead from Vercel egress (fetch failed,
  // re-verified 2026-12-28). alternates{} exists in the bundle transform
  // (dash/hls entries) but was empty in all 14 live samples; HLS alternates
  // are wired through /hls proxy anyway, DASH has no player here.
  const seenUrls = new Set<string>();
  const qualities = stream?.qualities || {};
  for (const [q, v] of Object.entries<any>(qualities)) {
    const u = typeof v === "string" ? v : v?.url;
    if (!u || typeof u !== "string" || seenUrls.has(u)) continue;
    let host = "";
    try { host = new URL(u).hostname; } catch { continue; }
    if (host.includes("fzmovies")) continue;
    seenUrls.add(u);
    const fileRes = decodeURIComponent(u).match(/[-_](\d{3,4})P[-_.]/i)?.[1];
    sources.push({
      quality: `${fileRes || q}p`,
      url: u,
      provider: `vidlink (${host.split(".")[0]})`,
      type: "mp4",
      ref: (v?.headers?.referer || v?.headers?.Referer || "").includes("filmboom") ? "filmboom" : undefined,
    });
  }
  for (const [name, alt] of Object.entries<any>(stream?.alternates || {})) {
    if (alt?.type === "hls" && alt?.playlist) {
      const ck = alt.headers?.Cookie || alt.headers?.cookie || "";
      const rf = alt.headers?.Referer || alt.headers?.referer || "";
      sources.push({
        quality: "Auto",
        url: `/hls/manifest?url=${encodeURIComponent(alt.playlist)}&ck=${encodeURIComponent(ck)}&ref=${encodeURIComponent(rf)}`,
        provider: `vidlink (alt ${name})`,
        type: "hls",
      });
    }
  }
  const subtitles = (stream?.captions || [])
    .filter((c: any) => c?.url)
    .map((c: any) => ({
      language: String(c.language || c.label || c.lanName || "Unknown"),
      url: `/subtitle?url=${encodeURIComponent(c.url)}`,
    }));
  const result = { sources, subtitles, provider: "vidlink" };
  if (sources.length > 0) vidlinkCache.set(cacheKey, { data: result, expires: Date.now() + 50 * 60 * 1000 });
  return result;
}

// ─── StreamHG resolver — 198.252.105.159 (REA 2026-12-29) ───────────
// WordPress (muvipro) catalog "LK21 Gratis Indo" on a bare IP. Owner
// directive 2026-12-29: install it despite the mostly-adult catalog,
// via the StreamHG slot only. Flow:
//   wp-json search (title) → post slug → ?player=4 page →
//   iplayerhls.com/e/<code> embed → packed-JS unpack →
//   hls2 master on *.cdn-centaurus.com (signed token, asn= bound).
// The token is bound to the egress that fetched the embed (manifest
// from another egress = 403 even with correct Referer), so resolve
// fetches embed + master + variant in ONE invocation and playback
// goes through /streamhg/manifest + /streamhg/segment on this same
// Vercel egress. That burns Vercel Fast Origin Transfer for every
// segment — this source sits AFTER lk21 in the chain for that reason.
// Hardsub only; no separate subtitle tracks. Movies only.
const STREAMHG_SITE = "http://198.252.105.159";
const streamhgCache = new Map<string, CacheEntry>();
const STREAMHG_CACHE_TTL_MS = 60 * 60 * 1000; // token e=129600 (36h); 1h is safe

// Dean Edwards packer unpack WITHOUT eval: parse p/a/c/k and run the
// standard substitution. Remote code is never executed server-side.
function unpackPackedJs(html: string): string | null {
  const m = /eval\(function\(p,a,c,k,e,d\)\{[\s\S]*?\}\('((?:\\.|[^'\\])*)',(\d+),(\d+),'((?:\\.|[^'\\])*)'\.split\('\|'\)/.exec(html);
  if (!m) return null;
  const unesc = (s: string) => s.replace(/\\(.)/g, "$1");
  let p = unesc(m[1]);
  const a = Number(m[2]);
  let c = Number(m[3]);
  const k = unesc(m[4]).split("|");
  const encode = (n: number): string =>
    (n < a ? "" : encode(Math.floor(n / a))) +
    ((n %= a) > 35 ? String.fromCharCode(n + 29) : n.toString(36));
  while (c--) {
    if (k[c]) p = p.replace(new RegExp(`\\b${encode(c)}\\b`, "g"), k[c]);
  }
  return p;
}

function streamhgHostAllowed(u: string): boolean {
  try {
    const url = new URL(u);
    if (url.protocol !== "https:") return false;
    return (
      /^[a-z0-9-]+\.cdn-centaurus\.com$/i.test(url.hostname) ||
      url.hostname === "cdn-centaurus.com" ||
      /^[a-z0-9-]+\.leadershipstrategy\.sbs$/i.test(url.hostname) ||
      url.hostname === "leadershipstrategy.sbs" ||
      url.hostname === "qooglecdn.com" ||
      /^[a-z0-9-]+\.qooglecdn\.com$/i.test(url.hostname) ||
      (["iplayerhls.com", "hgcloud.to", "streamhg.com", "hglink.to"].includes(url.hostname) &&
        url.pathname.startsWith("/stream/"))
    );
  } catch {
    return false;
  }
}

function streamhgNorm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

async function streamhgResolve(title: string, year: string | undefined) {
  const notes: string[] = [];
  // Slug-guess fast path: wp-json search on this host takes ~13s, most
  // posts are /{title-slug}/ or /{title-slug}-{year}/. Try guesses
  // first; search only when no guess page carries a StreamHG embed.
  const slugBase = streamhgNorm(title).replace(/ /g, "-");
  const guesses = [...new Set([
    `${STREAMHG_SITE}/${slugBase}/`,
    ...(year ? [`${STREAMHG_SITE}/${slugBase}-${year}/`] : []),
  ])].map((url) => ({ id: 0, title, url, score: 90 }));
  // Guess pages in parallel: this host is slow (~15s/page worst case)
  // and sequential probing blew the 60s function limit live.
  const guessResults = await Promise.all(
    guesses.map((g) => streamhgTryCandidates([g], notes).catch(() => null))
  );
  const fromGuesses = guessResults.find((r) => r && r.sources.length > 0);
  if (fromGuesses) return fromGuesses;
  const searchUrl =
    `${STREAMHG_SITE}/wp-json/wp/v2/search?search=${encodeURIComponent(title)}&per_page=20`;
  let sRes: Response;
  try {
    sRes = await fetch(searchUrl, {
      headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    });
  } catch (e: any) {
    return { sources: [], subtitles: [], provider: "streamhg",
      notes: [...notes, `wp-json search: ${String(e?.message || e).slice(0, 100)}`] };
  }
  if (!sRes.ok) {
    return { sources: [], subtitles: [], provider: "streamhg",
      notes: [...notes, `wp-json search HTTP ${sRes.status}`] };
  }
  const hits: Array<{ id: number; title: string; url: string }> = await sRes.json();
  const want = streamhgNorm(title);
  const scored = hits
    .map((h) => {
      const slug = streamhgNorm(decodeURIComponent(new URL(h.url).pathname));
      const t = streamhgNorm(h.title || "");
      let score = 0;
      if (t === want || slug === want) score = 100;
      else if (t.startsWith(want) || slug.startsWith(want)) score = 80;
      else if (t.includes(want) || slug.includes(want)) score = 60;
      const slugYear = /(?:^|\s)(19|20)\d{2}(?:\s|$)/.exec(slug)?.[0]?.trim();
      if (year && slugYear) score += slugYear === year ? 20 : -50;
      return { ...h, score };
    })
    .filter((h) => h.score >= 60)
    .sort((x, y) => y.score - x.score)
    .slice(0, 2);
  if (scored.length === 0) {
    return { sources: [], subtitles: [], provider: "streamhg", notes: [...notes, `no wp-json match for "${title}"`] };
  }
  const fromSearch = await streamhgTryCandidates(scored, notes);
  return fromSearch || { sources: [], subtitles: [], provider: "streamhg", notes };
}

async function streamhgTryCandidates(
  candidates: Array<{ id: number; title: string; url: string; score: number }>,
  notes: string[]
) {
  for (const hit of candidates) {
    // StreamHG slot varies by post age: player=4 (iplayerhls) on older
    // posts, player=3 (hgcloud) on newer ones. Probe both in parallel;
    // sequential probing blew the function timeout on this slow host.
    const perPlayer = await Promise.all([4, 3].map(async (player) => {
      try {
        const pageUrl = `${hit.url}${hit.url.includes("?") ? "&" : "?"}player=${player}`;
        const pRes = await fetch(pageUrl, {
          headers: { "User-Agent": BROWSER_UA, Accept: "text/html" },
          signal: AbortSignal.timeout(30000),
        });
        if (!pRes.ok) { notes.push(`${hit.title} player=${player}: HTTP ${pRes.status}`); return null; }
        const page = await pRes.text();
        const embed = /https:\/\/(?:iplayerhls\.com|hgcloud\.to|streamhg\.com|hglink\.to|dhtpre\.com)\/e\/[A-Za-z0-9]+/.exec(page)?.[0];
        if (!embed) { notes.push(`${hit.title} player=${player}: no StreamHG embed`); return null; }

        const eRes = await fetch(embed, {
          headers: { "User-Agent": BROWSER_UA, Accept: "text/html", Referer: pageUrl },
          signal: AbortSignal.timeout(8000),
        });
        if (!eRes.ok) { notes.push(`embed ${embed}: HTTP ${eRes.status}`); return null; }
        const unpacked = unpackPackedJs(await eRes.text());
        if (!unpacked) { notes.push(`embed ${embed}: packed JS not found`); return null; }
        const master =
          /"hls2"\s*:\s*"(https:\/\/[^"]+\.m3u8[^"]*)"/.exec(unpacked)?.[1] ||
          /(https:\/\/[a-z0-9.-]+\.cdn-centaurus\.com\/[^"'\s]+\.m3u8[^"'\s]*)/.exec(unpacked)?.[1];
        if (!master || !streamhgHostAllowed(master)) {
          notes.push(`embed ${embed}: no allowed HLS master`);
          return null;
        }

        // Verify + measure in the same invocation that minted the token.
        // Ladder: hls2 master with Origin, without Origin, then the
        // hls4 /stream/ path on the embed host (live 2026-12-29: hls2
        // master answered 502 from Vercel egress).
        const hls4Path = /"hls4"\s*:\s*"([^"]+)"/.exec(unpacked)?.[1];
        const attempts: Array<{ url: string; origin: boolean; label: string }> = [
          { url: master, origin: true, label: "hls2+origin" },
          { url: master, origin: false, label: "hls2" },
          // hls4 variant segments can sit on dead hosts (qooglecdn.com
          // domain expired, parked page). The hls2 tree usually carries
          // the same index-v1-a1 playlist with cdn-centaurus segments,
          // so try it before hls4.
          { url: master.replace(/master\.m3u8/, "index-v1-a1.m3u8"), origin: true, label: "hls2-variant" },
          ...(hls4Path
            ? [{ url: new URL(hls4Path, embed).toString(), origin: true, label: "hls4" }]
            : []),
        ];
        let masterText = "";
        let masterUsed = master;
        for (const att of attempts) {
          if (!streamhgHostAllowed(att.url)) return null;
          try {
            const mRes = await fetch(att.url, {
              headers: {
                "User-Agent": BROWSER_UA, Accept: "*/*", Referer: embed,
                ...(att.origin ? { Origin: new URL(embed).origin } : {}),
              },
              signal: AbortSignal.timeout(8000),
            });
            if (!mRes.ok) { notes.push(`${att.label} fetch HTTP ${mRes.status}`); return null; }
            const text = await mRes.text();
            if (!text.includes("#EXTM3U")) { notes.push(`${att.label}: not a playlist`); return null; }
            masterText = text;
            masterUsed = att.url;
            break;
          } catch (e: any) {
            notes.push(`${att.label}: ${String(e?.message || e).slice(0, 80)}`);
          }
        }
        if (!masterText) return null;
        let quality = "Auto";
        let duration: number | undefined;
        const variantMatch = /#EXT-X-STREAM-INF:[^\n]*RESOLUTION=\d+x(\d+)[^\n]*\n([^\n#]+)/.exec(masterText);
        const variantUrl = variantMatch
          ? new URL(variantMatch[2].trim(), masterUsed).toString()
          : masterUsed;
        if (variantMatch) quality = `${variantMatch[1]}p`;
        if (streamhgHostAllowed(variantUrl)) {
          const vRes = await fetch(variantUrl, {
            headers: { "User-Agent": BROWSER_UA, Accept: "*/*", Referer: embed, Origin: new URL(embed).origin },
            signal: AbortSignal.timeout(8000),
          });
          if (vRes.ok) {
            const vText = await vRes.text();
            const total = [...vText.matchAll(/#EXTINF:([\d.]+)/g)]
              .reduce((acc, x) => acc + Number(x[1]), 0);
            if (total > 0) duration = Math.round(total);
          } else {
            notes.push(`variant fetch HTTP ${vRes.status}`);
          }
        }

        // Segment sanity: a playlist whose segments are parked/dead
        // HTML must not enter the chain as a playable source.
        try {
          const vText2 = variantUrl === masterUsed
            ? masterText
            : await (await streamhgFetch(variantUrl, embed, 8000)).text();
          const firstSeg = vText2.split("\n").map((l) => l.trim())
            .find((l) => l && !l.startsWith("#"));
          if (firstSeg) {
            const segUrl = new URL(firstSeg, variantUrl).toString();
            if (streamhgHostAllowed(segUrl)) {
              const segRes = await streamhgFetch(segUrl, embed, 8000, "bytes=0-1023");
              const segBody = new Uint8Array(await segRes.arrayBuffer());
              const isTs = segBody[0] === 0x47;
              const isHtml = segBody[0] === 0x3c;
              if (!segRes.ok || isHtml || !isTs) {
                notes.push(`segment check failed HTTP ${segRes.status}${isHtml ? " (HTML/parked)" : ""} host=${new URL(segUrl).hostname}`);
                return null;
              }
            }
          }
        } catch (e: any) {
          notes.push(`segment check: ${String(e?.message || e).slice(0, 80)}`);
          return null;
        }

        const proxied =
          `/streamhg/manifest?u=${encodeURIComponent(masterUsed)}&ref=${encodeURIComponent(embed)}`;
        return {
          sources: [{ quality, url: proxied, provider: "streamhg (lk21 gratis)", type: "hls" }],
          subtitles: [],
          provider: "streamhg",
          matchedTitle: hit.title,
          duration,
          notes,
        };
      } catch (e: any) {
        notes.push(`${hit.title} player=${player}: ${String(e?.message || e).slice(0, 100)}`);
      }
      return null;
    }));
    const found = perPlayer.find((r) => r && r.sources.length > 0);
    if (found) return found;
  }
  return null;
}


// Fetch following redirects manually so Referer/Origin survive the
// iplayerhls.com/stream 302 hop to cdn-centaurus (undici drops them
// cross-origin) and every hop stays inside the host allowlist.
async function streamhgFetch(target: string, ref: string, timeoutMs: number, range?: string | null): Promise<Response> {
  let current = target;
  for (let hop = 0; hop < 4; hop++) {
    const h: Record<string, string> = {
      "User-Agent": BROWSER_UA, Accept: "*/*", Referer: ref, Origin: new URL(ref).origin,
    };
    if (range) h["Range"] = range;
    const res = await fetch(current, {
      headers: h, redirect: "manual", signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return res;
      const next = new URL(loc, current).toString();
      if (!streamhgHostAllowed(next)) return res;
      current = next;
      continue;
    }
    return res;
  }
  throw new Error("too many redirects");
}

async function handleStreamhgManifest(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const target = url.searchParams.get("u") || "";
  const ref = url.searchParams.get("ref") || "https://iplayerhls.com/";
  if (!streamhgHostAllowed(target)) {
    return Response.json({ error: "host not allowed" }, { status: 403, headers: CORS });
  }
  try {
    const res = await streamhgFetch(target, ref, 20000);
    if (!res.ok) return Response.json({ error: `manifest HTTP ${res.status}` }, { status: 502, headers: CORS });
    const text = await res.text();
    const rewrite = (u: string) => {
      const abs = new URL(u, target).toString();
      const kind = abs.includes(".m3u8") ? "manifest" : "segment";
      return `/api/nobar/streamhg/${kind}?u=${encodeURIComponent(abs)}&ref=${encodeURIComponent(ref)}`;
    };
    const rewritten = text.split("\n").map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_m, u) => `URI="${rewrite(u)}"`);
      }
      return rewrite(t);
    }).join("\n");
    return new Response(rewritten, {
      headers: { ...CORS, "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store" },
    });
  } catch (e: any) {
    return Response.json({ error: String(e?.message || e) }, { status: 502, headers: CORS });
  }
}

async function handleStreamhgSegment(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const target = url.searchParams.get("u") || "";
  const ref = url.searchParams.get("ref") || "https://iplayerhls.com/";
  if (!streamhgHostAllowed(target)) {
    return Response.json({ error: "host not allowed" }, { status: 403, headers: CORS });
  }
  try {
    const res = await streamhgFetch(target, ref, 60000, req.headers.get("range"));
    const headers: Record<string, string> = { ...CORS, "Cache-Control": "no-store" };
    for (const k of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      const v = res.headers.get(k); if (v) headers[k] = v;
    }
    return new Response(res.body, { status: res.status, headers });
  } catch (e: any) {
    return Response.json({ error: String(e?.message || e) }, { status: 502, headers: CORS });
  }
}

// ─── videonode.de resolver (REA 2026-12-29) ─────────────────────────
// videonode.de is not a catalog: it is the embed router LK21 (lk21.de →
// tvNN.lk21official.cc) puts in front of three file hosts:
//   iframe3/p2p/<id>    → POST /api.php host=p2p    → playcdn.de/<slug>
//                         → GET playcdn.de/verify/<slug> → HLS fileUrl
//   iframe3/cast/<id>   → POST /api.php host=cast   → mfw09.org/e/<code>
//                         → ECDSA attest + PoW + AES-GCM playback → HLS
//   iframe/hydrax/<id>  → POST /api.php host=hydrax → abyssplayer slug
//                         (SoTrym MP4 on GCS; embed-domain locked since
//                         2026-12-12, no direct source returned)
// No TMDB-id search exists; discovery is title slug on lk21.de.
type VnHost = "p2p" | "cast" | "hydrax";
interface VnSource { quality: string; url: string; provider: string; type: string }

async function vnApiPhp(host: VnHost, id: string): Promise<string> {
  const res = await fetch("https://videonode.de/api.php", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Referer: "https://videonode.de/",
      "User-Agent": BROWSER_UA,
    },
    body: `host=${host}&id=${encodeURIComponent(id)}`,
  });
  if (!res.ok) throw new Error(`videonode api.php HTTP ${res.status}`);
  const data = (await res.json()) as { embedUrl?: string; error?: string };
  if (!data.embedUrl) throw new Error(`videonode api.php: ${data.error || "no embedUrl"}`);
  return data.embedUrl;
}

async function vnResolveP2p(id: string): Promise<VnSource[]> {
  const embedUrl = await vnApiPhp("p2p", id);
  const slug = embedUrl.split("/").pop()?.split("?")[0];
  if (!slug) throw new Error("playcdn slug not found");
  const res = await fetch(`https://playcdn.de/verify/${slug}`, {
    headers: { "User-Agent": BROWSER_UA, Referer: "https://playcdn.de/" },
  });
  if (!res.ok) throw new Error(`playcdn verify HTTP ${res.status}`);
  const data = (await res.json()) as { status?: string; fileUrl?: string };
  if (data.status !== "success" || !data.fileUrl) throw new Error(`playcdn verify: ${data.status || "no fileUrl"}`);
  return [{ quality: "Auto", url: data.fileUrl, provider: "videonode (p2p/playcdn)", type: "hls" }];
}

// cast PoW hash (custom SipHash-like, from mfw09 pow.js)
const VN_BE = 512, VN_LT = VN_BE - 1, VN_LR = 0x9e3779b1, VN_HR = 0x85ebca77;
const vnRot = (t: number, e: number) => ((t << e) | (t >>> (32 - e))) >>> 0;
function vnMix(t: Uint32Array) {
  t[0] = (t[0] + t[1]) >>> 0; t[3] = vnRot(t[3] ^ t[0], 16);
  t[2] = (t[2] + t[3]) >>> 0; t[1] = vnRot(t[1] ^ t[2], 12);
  t[0] = (t[0] + t[1]) >>> 0; t[3] = vnRot(t[3] ^ t[0], 8);
  t[2] = (t[2] + t[3]) >>> 0; t[1] = vnRot(t[1] ^ t[2], 7);
}
function vnHash(t: Uint8Array): Uint32Array {
  const e = new Uint32Array([1779033703, 3144134277, 1013904242, 2773480762]);
  for (let i = 0; i < t.length; i++) { e[0] = vnRot((e[0] + t[i]) >>> 0, 7); vnMix(e); }
  for (let i = 0; i < 8; i++) vnMix(e);
  const r = new Uint32Array(VN_BE);
  for (let i = 0; i < VN_BE; i++) { vnMix(e); r[i] = (e[0] ^ e[2]) >>> 0; }
  for (let i = 0; i < 2; i++) for (let s = 0; s < VN_BE; s++) {
    const a = r[s] & VN_LT;
    let c = vnRot((r[s] + r[a]) >>> 0, 13);
    c = (c ^ (Math.imul(r[(s + 1) & VN_LT], VN_LR) >>> 0)) >>> 0;
    r[s] = c; e[0] = (e[0] ^ c) >>> 0; vnMix(e);
  }
  const n = new Uint32Array(8), o = VN_BE / 8;
  for (let i = 0; i < 8; i++) {
    vnMix(e); let s = e[0];
    for (let c = 0; c < o; c++) { const d = r[i * o + c]; s = vnRot((s + d) >>> 0, 5); s = (s ^ (Math.imul(d, VN_HR) >>> 0)) >>> 0; }
    n[i] = (s ^ e[2]) >>> 0;
  }
  return n;
}
function vnLeadingZeros(t: Uint32Array): number {
  let e = 0;
  for (const n of t) { if (n === 0) { e += 32; continue; } return e + Math.clz32(n); }
  return e;
}
function vnB64UrlDecode(s: string): Uint8Array {
  const t = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(t + "=".repeat((4 - (t.length % 4)) % 4));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
function vnB64UrlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

async function vnResolveCast(id: string): Promise<VnSource[]> {
  const embedUrl = await vnApiPhp("cast", id);
  const code = embedUrl.split("/").pop()?.split("?")[0];
  if (!code) throw new Error("mfw09 code not found");
  const base = new URL(embedUrl).origin;
  const post = async (path: string, body: unknown, extra: Record<string, string> = {}) => {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": BROWSER_UA, Referer: `${base}/e/${code}`, ...extra },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`cast ${path} HTTP ${res.status}`);
    return res.json() as Promise<any>;
  };
  const challenge = await post("/api/videos/access/challenge", {});
  const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const signature = vnB64UrlEncode(new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, keyPair.privateKey, new TextEncoder().encode(challenge.nonce))));
  const pubKey = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const attest = await post("/api/videos/access/attest", {
    viewer_id: "", device_id: "", challenge_id: challenge.challenge_id, nonce: challenge.nonce,
    signature, public_key: pubKey,
    client: {
      user_agent: BROWSER_UA, architecture: "x86", bitness: "64", platform: "Win32",
      platform_version: "", model: "", ua_full_version: "137.0.0.0",
      brand_full_versions: [{ brand: "Chromium", version: "137.0.0.0" }],
      pixel_ratio: 1, screen_width: 1920, screen_height: 1080, color_depth: 24,
      languages: ["id-ID", "id", "en-US"], timezone: "Asia/Jakarta",
      hardware_concurrency: 8, device_memory: 8, touch_points: 0,
      webgl_vendor: "Google Inc. (Google)", webgl_renderer: "ANGLE (Google Vulkan)",
    },
  });
  if (!attest.token) throw new Error("cast attest: no token");
  const fingerprint = { token: attest.token, viewer_id: attest.viewer_id, device_id: attest.device_id, confidence: attest.confidence };
  const embedHeaders = {
    "X-Embed-Origin": "videonode.de",
    "X-Embed-Referer": "https://videonode.de/",
    "X-Embed-Parent": `${base}/e/${code}`,
  };
  const cap = await post(`/api/videos/${code}/embed/captcha`, { fingerprint }, embedHeaders);
  let solution: string | null = null;
  const start = Date.now();
  for (let counter = 0; ; counter++) {
    if (vnLeadingZeros(vnHash(new TextEncoder().encode(`${cap.pow_nonce}:${counter}`))) >= cap.pow_difficulty) {
      solution = String(counter); break;
    }
    if ((counter & 1023) === 0 && Date.now() - start > 20000) break;
  }
  if (solution === null) throw new Error("cast PoW timeout");
  const ver = await post(`/api/videos/${code}/embed/captcha/verify`,
    { pow_token: cap.pow_token, solution, fingerprint }, embedHeaders);
  if (!ver.token) throw new Error("cast captcha verify: no token");
  const pb = await post(`/api/videos/${code}/embed/playback`, { fingerprint },
    { ...embedHeaders, "X-Captcha-Token": ver.token });
  const playback = pb.playback;
  if (!playback) throw new Error("cast playback: empty");
  const version = parseInt(String(playback.version || "1"), 10);
  const parts: string[] = playback.key_parts || [];
  const selected = version >= 1 && version <= 20
    ? [parts[version - 1], parts[31 - version - 1]].filter(Boolean)
    : parts;
  const decoded = selected.map(vnB64UrlDecode);
  const key = new Uint8Array(decoded.reduce((a, p) => a + p.length, 0));
  let off = 0;
  for (const p of decoded) { key.set(p, off); off += p.length; }
  const cryptoKey = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: vnB64UrlDecode(playback.iv) }, cryptoKey, vnB64UrlDecode(playback.payload));
  const config = JSON.parse(new TextDecoder().decode(plain));
  return (config.sources || [])
    .filter((s: any) => s?.url)
    .map((s: any) => ({
      quality: String(s.label || s.quality || "Auto"),
      url: String(s.url),
      provider: "videonode (cast/mfw09)",
      type: "hls",
    }));
}

async function vnResolveById(id: string, host: VnHost): Promise<{ sources: VnSource[]; note?: string }> {
  if (host === "p2p") return { sources: await vnResolveP2p(id) };
  if (host === "cast") return { sources: await vnResolveCast(id) };
  const embedUrl = await vnApiPhp("hydrax", id);
  return { sources: [], note: `hydrax embed ${embedUrl} (domain-locked, no direct source)` };
}

function vnSlug(title: string): string {
  return title.toLowerCase().replace(/[''`]/g, "").replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
}

async function videonodeResolve(title: string, year: string | undefined, kind: "movie" | "tv", season: number, episode: number) {
  const tried: Array<{ url: string; status: number | string; ids: number }> = [];
  const base = vnSlug(title);
  const slugs = [...new Set([
    ...(year ? [`${base}-${year}`] : []),
    base,
    base.replace(/^the-/, ""),
    ...(year ? [`${base.replace(/^the-/, "")}-${year}`] : []),
  ])];
  const paths: string[] = [];
  for (const slug of slugs) {
    if (kind === "tv") paths.push(`/series/${slug}-season-${season}-episode-${episode}/`, `/series/${slug}/`);
    else paths.push(`/movie/${slug}/`);
  }
  const found = new Map<string, { host: VnHost; id: string }>();
  for (const path of paths) {
    const url = `https://lk21.de${path}`;
    try {
      const res = await fetch(url, { headers: LK21_HEADERS, redirect: "follow" });
      const html = await res.text();
      const ids = [...html.matchAll(/videonode\.de\/iframe3?\/(p2p|cast|hydrax)\/([A-Za-z0-9_-]+)/g)];
      tried.push({ url: res.url, status: res.status, ids: ids.length });
      for (const m of ids) found.set(`${m[1]}:${m[2]}`, { host: m[1] as VnHost, id: m[2] });
      if (found.size > 0) break;
    } catch (e) {
      tried.push({ url, status: e instanceof Error ? e.message.slice(0, 80) : "error", ids: 0 });
    }
  }
  const sources: VnSource[] = [];
  const notes: string[] = [];
  // p2p first (cheapest), then cast; hydrax yields no direct source.
  const ordered = [...found.values()].sort((a, b) =>
    ({ p2p: 0, cast: 1, hydrax: 2 }[a.host] - { p2p: 0, cast: 1, hydrax: 2 }[b.host]));
  for (const entry of ordered) {
    try {
      const r = await vnResolveById(entry.id, entry.host);
      sources.push(...r.sources);
      if (r.note) notes.push(r.note);
      if (sources.length > 0 && entry.host === "p2p") break;
    } catch (e) {
      notes.push(`${entry.host}/${entry.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { sources, subtitles: [], provider: "videonode", ids: ordered, tried, notes };
}

// ─── HTTP server ──────────────────────────────────────────────────────
export async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  if (path === "/" || path === "/health") {
    return Response.json(
      {
        ok: true,
        service: "nobar-proxy (non-CF)",
        version: "2.0.0",
        endpoints: [
          "/health", "/lk21/search?q=", "/lk21/resolve?title=&year=&kind=",
          "/mzfi/resolve?title=&year=&kind=&season=&episode=", "/mzfi/health", "/vidlink/resolve?tmdbId=&kind=&season=&episode=",
          "/mp4?url=", "/subtitle?url=", "/streamhg/resolve?title=&year=",
        ],
      },
      { headers: CORS }
    );
  }

  if (path === "/lk21/search") {
    const q = url.searchParams.get("q") || "";
    if (!q) return Response.json({ error: "q parameter required" }, { status: 400, headers: CORS });
    try {
      const results = await lk21Search(q);
      return Response.json({ query: q, count: results.length, results }, { headers: CORS });
    } catch (e) {
      return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502, headers: CORS });
    }
  }

  if (path === "/lk21/resolve") {
    const title = url.searchParams.get("title") || "";
    const year = url.searchParams.get("year") || undefined;
    const kind = (url.searchParams.get("kind") || "movie") as "movie" | "tv";
    const season = Number(url.searchParams.get("season")) || 1;
    const episode = Number(url.searchParams.get("episode")) || 1;
    if (!title) return Response.json({ error: "title parameter required" }, { status: 400, headers: CORS });

    const cacheKey = `lk21:${kind}:${title}:${year || ""}:${kind === "tv" ? `${season}x${episode}` : "-"}`;
    const hit = lk21Cache.get(cacheKey);
    if (hit && hit.expires > Date.now()) {
      return Response.json({ ...(hit.data as object), cached: true }, { headers: CORS });
    }

    try {
      const result = await lk21Resolve(title, year, kind, season, episode);
      const responseData = { title, year, kind, season, episode, ...result };
      if (result.sources.length > 0) {
        lk21Cache.set(cacheKey, { data: responseData, expires: Date.now() + LK21_CACHE_TTL_MS });
      }
      return Response.json(responseData, { headers: CORS });
    } catch (e) {
      return Response.json(
        { sources: [], subtitles: [], error: e instanceof Error ? e.message : String(e) },
        { status: 502, headers: CORS }
      );
    }
  }

  // ─── mzfi (hakunaymatata) full resolver ─────────────────────────────
  // GET /mzfi/resolve?title=Inception&year=2010&kind=movie
  // GET /mzfi/resolve?title=Breaking%20Bad&kind=tv&season=5&episode=1
  if (path === "/mzfi/resolve" || path === "/mzfi/resolve/") {
    const title = url.searchParams.get("title") || "";
    const year = url.searchParams.get("year") || undefined;
    const kind = (url.searchParams.get("kind") || "movie") as "movie" | "tv";
    const season = Number(url.searchParams.get("season")) || 1;
    const episode = Number(url.searchParams.get("episode")) || 1;
    if (!title) return Response.json({ error: "title parameter required" }, { status: 400, headers: CORS });

    const runtimeMin = Number(url.searchParams.get("runtime")) || undefined;
    const result = await mzfiResolve({ title, year, kind, season, episode, runtimeMin });
    return Response.json(
      { title, year: year || "", kind, season, episode, ...result },
      { headers: CORS }
    );
  }

  if (path === "/mzfi/health") {
    try {
      const token = await mzfiGetToken();
      if (!token) return Response.json({ ok: false, token: false }, { headers: CORS });
      const session = await mzfiNegotiate();
      return Response.json(
        { ok: true, token: true, session: { mode: session.mode, kid: session.kid || null, site: session.site } },
        { headers: CORS }
      );
    } catch (e) {
      return Response.json(
        { ok: false, error: e instanceof Error ? e.message.slice(0, 150) : String(e) },
        { headers: CORS }
      );
    }
  }

  if (path === "/vidlink/resolve" || path === "/vidlink/resolve/") {
    const tmdbId = url.searchParams.get("tmdbId") || "";
    const kind = (url.searchParams.get("kind") || "movie") as "movie" | "tv";
    const season = Number(url.searchParams.get("season")) || 1;
    const episode = Number(url.searchParams.get("episode")) || 1;
    if (!/^\d+$/.test(tmdbId)) return Response.json({ error: "tmdbId required" }, { status: 400, headers: CORS });
    try {
      const result = await vidlinkResolve(tmdbId, kind, season, episode);
      return Response.json({ tmdbId, kind, season, episode, ...result }, { headers: CORS });
    } catch (e) {
      return Response.json({ sources: [], subtitles: [], error: e instanceof Error ? e.message : String(e) }, { status: 502, headers: CORS });
    }
  }

  if (path === "/videonode/resolve" || path === "/videonode/resolve/") {
    const title = url.searchParams.get("title") || "";
    const year = url.searchParams.get("year") || undefined;
    const kind = (url.searchParams.get("kind") || "movie") as "movie" | "tv";
    const season = Number(url.searchParams.get("season")) || 1;
    const episode = Number(url.searchParams.get("episode")) || 1;
    if (!title) return Response.json({ error: "title parameter required" }, { status: 400, headers: CORS });
    try {
      const result = await videonodeResolve(title, year, kind, season, episode);
      return Response.json({ title, year: year || "", kind, season, episode, ...result },
        { headers: { ...CORS, "Cache-Control": "no-store" } });
    } catch (e) {
      return Response.json({ sources: [], subtitles: [], error: e instanceof Error ? e.message : String(e) },
        { status: 502, headers: CORS });
    }
  }

  if (path === "/videonode/play" || path === "/videonode/play/") {
    const id = url.searchParams.get("id") || "";
    const host = (url.searchParams.get("host") || "p2p") as VnHost;
    if (!/^[A-Za-z0-9_-]+$/.test(id) || !["p2p", "cast", "hydrax"].includes(host)) {
      return Response.json({ error: "id and host=p2p|cast|hydrax required" }, { status: 400, headers: CORS });
    }
    try {
      const result = await vnResolveById(id, host);
      return Response.json({ id, host, subtitles: [], ...result },
        { headers: { ...CORS, "Cache-Control": "no-store" } });
    } catch (e) {
      return Response.json({ sources: [], subtitles: [], error: e instanceof Error ? e.message : String(e) },
        { status: 502, headers: CORS });
    }
  }

  if (path === "/streamhg/resolve" || path === "/streamhg/resolve/") {
    const title = url.searchParams.get("title") || "";
    const year = url.searchParams.get("year") || undefined;
    if (!title) return Response.json({ error: "title parameter required" }, { status: 400, headers: CORS });
    const cacheKey = `streamhg:${title}:${year || ""}`;
    const hit = streamhgCache.get(cacheKey);
    if (hit && hit.expires > Date.now()) {
      return Response.json({ ...(hit.data as object), cached: true },
        { headers: { ...CORS, "Cache-Control": "no-store" } });
    }
    try {
      const result = await streamhgResolve(title, year);
      const responseData = { title, year: year || "", kind: "movie", ...result };
      if (result.sources.length > 0) {
        streamhgCache.set(cacheKey, { data: responseData, expires: Date.now() + STREAMHG_CACHE_TTL_MS });
      }
      return Response.json(responseData, { headers: { ...CORS, "Cache-Control": "no-store" } });
    } catch (e) {
      return Response.json({ sources: [], subtitles: [], error: e instanceof Error ? e.message : String(e) },
        { status: 502, headers: CORS });
    }
  }
  if (path === "/streamhg/manifest" || path === "/streamhg/manifest/") return handleStreamhgManifest(req);
  if (path === "/streamhg/segment" || path === "/streamhg/segment/") return handleStreamhgSegment(req);

  if (path === "/mp4" || path === "/mp4/") return handleMp4(req);
  if (path === "/hls/manifest" || path === "/hls/manifest/") return handleHlsManifest(req);
  if (path === "/hls/segment" || path === "/hls/segment/") return handleHlsSegment(req);

  if (path === "/subtitle" || path === "/subtitle/") return handleSubtitle(req);
  if (path === "/ytm/player" || path === "/ytm/player/") return handleYtmPlayer(req);
  if (path === "/ytm/stream" || path === "/ytm/stream/") return handleYtmStream(req);
  if (path === "/ytm/innertube" || path === "/ytm/innertube/") return handleYtmInnertube(req);

  return Response.json(
    {
      error: "Not found",
      endpoints: [
        "/health", "/lk21/search?q=", "/lk21/resolve?title=&year=&kind=",
        "/mzfi/resolve?title=&year=&kind=&season=&episode=", "/mp4?url=", "/subtitle?url=",
      ],
    },
    { status: 404, headers: CORS }
  );
}


// ─── HLS proxy: Edge-Cache-Cookie injection + segment rewrite ────────
function hlsHeaders(url: URL): Record<string, string> {
  const h: Record<string, string> = { "User-Agent": BROWSER_UA, Accept: "*/*" };
  const ck = url.searchParams.get("ck");
  const ref = url.searchParams.get("ref");
  if (ck) h["Cookie"] = ck;
  if (ref) { h["Referer"] = ref; try { h["Origin"] = new URL(ref).origin; } catch {} }
  return h;
}
async function handleHlsManifest(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const target = url.searchParams.get("url") || "";
  if (!/^https:\/\/[a-z0-9.-]*hakunaymatata\.com\//.test(target)) {
    return Response.json({ error: "host not allowed" }, { status: 403, headers: CORS });
  }
  try {
    const res = await fetch(target, { headers: hlsHeaders(url), signal: AbortSignal.timeout(20000) });
    if (!res.ok) return Response.json({ error: `manifest HTTP ${res.status}` }, { status: 502, headers: CORS });
    const text = await res.text();
    const ck = url.searchParams.get("ck") || "";
    const ref = url.searchParams.get("ref") || "";
    const rewritten = text.split("\n").map((line) => {
      const t = line.trim();
      if (!t || t.startsWith("#")) return line;
      const abs = new URL(t, target).toString();
      return `/api/nobar/hls/segment/?url=${encodeURIComponent(abs)}&ck=${encodeURIComponent(ck)}&ref=${encodeURIComponent(ref)}`;
    }).join("\n");
    return new Response(rewritten, { headers: { ...CORS, "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store" } });
  } catch (e: any) {
    return Response.json({ error: String(e?.message || e) }, { status: 502, headers: CORS });
  }
}
async function handleHlsSegment(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const target = url.searchParams.get("url") || "";
  if (!/^https:\/\/[a-z0-9.-]*hakunaymatata\.com\//.test(target)) {
    return Response.json({ error: "host not allowed" }, { status: 403, headers: CORS });
  }
  const h = hlsHeaders(url);
  const range = req.headers.get("range");
  if (range) h["Range"] = range;
  try {
    const res = await fetch(target, { headers: h, signal: AbortSignal.timeout(60000) });
    const headers: Record<string, string> = { ...CORS, "Cache-Control": "no-store" };
    for (const k of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      const v = res.headers.get(k); if (v) headers[k] = v;
    }
    return new Response(res.body, { status: res.status, headers });
  } catch (e: any) {
    return Response.json({ error: String(e?.message || e) }, { status: 502, headers: CORS });
  }
}

// ─── YTM web (kj-apps/ytm): Innertube proxy ──────────────────────────
// Tokens/cookies come from the user's browser per-request and are only
// forwarded; nothing is stored server-side.
async function ytmAuthHeaders(req: Request, origin: string): Promise<Record<string, string>> {
  const h: Record<string, string> = {};
  const auth = req.headers.get("authorization");
  if (auth) h["Authorization"] = auth;
  // Audio elements cannot set headers: short-lived access token via query.
  const at = new URL(req.url).searchParams.get("at");
  if (!auth && at) h["Authorization"] = `Bearer ${at}`;
  const ck = req.headers.get("x-ytm-cookie");
  if (ck) {
    h["Cookie"] = ck;
    // Cookie alone does not authenticate Innertube (verified 21 Dec 2026:
    // fake cookie on IOS player = anonymous result). Web clients need
    // Authorization: SAPISIDHASH <ts>_<sha1(ts + " " + SAPISID + " " + origin)>
    // bound to the request origin (ytmusicapi scheme).
    if (!h["Authorization"]) {
      const sapisid = /(?:^|;\s*)(?:__Secure-3PAPISID|SAPISID)=([^;]+)/.exec(ck)?.[1];
      if (sapisid) {
        const ts = Math.floor(Date.now() / 1000);
        const digest = await crypto.subtle.digest(
          "SHA-1",
          new TextEncoder().encode(`${ts} ${sapisid} ${origin}`)
        );
        const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
        h["Authorization"] = `SAPISIDHASH ${ts}_${hex}`;
        h["X-Origin"] = origin;
      }
    }
  }
  const au = req.headers.get("x-ytm-authuser");
  if (au) h["X-Goog-AuthUser"] = au;
  else if (ck) h["X-Goog-AuthUser"] = "0";
  return h;
}
function ytmAuthKind(req: Request): { bearer: boolean; cookie: boolean } {
  return {
    bearer: !!(req.headers.get("authorization") || new URL(req.url).searchParams.get("at")),
    cookie: !!req.headers.get("x-ytm-cookie"),
  };
}
// Client ladder, verified live 21 Dec 2026 (VM egress, Despacito
// kJQP7kiw5Fk; Vercel egress bot-checks most videos for every client):
//   VISIONOS / IOS_PRODUCER + visitorData → player OK, itag 140 serves
//     the FULL file (range tail 200). Without visitorData VISIONOS is
//     LOGIN_REQUIRED bot-check even from a clean IP.
//   IOS / ANDROID / ANDROID_VR → player OK but googlevideo is PO-token
//     capped: ranges past ~1MiB and full-file fetches 403, so a song
//     dies mid-play. Last resort only, after Piped/Invidious.
//   ANDROID_MUSIC / IOS_MUSIC → LOGIN_REQUIRED "Please sign in"
//     anonymous; native clients for the OAuth Bearer path (invalid
//     Bearer → HTTP 401, proving the header is forwarded). Full-file
//     behaviour with a real token is unproven (no account tested).
//   WEB_REMIX / TVHTML5 / MWEB → UNPLAYABLE "page needs to be reloaded"
//     (PO token / attestation required); WEB → OK but SABR-only, no
//     direct URLs. None usable anonymous without a bgutil-style PO
//     token provider sidecar, which Vercel serverless cannot host.
const YTM_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
let visitorCache: { vd: string; expires: number } | null = null;
async function visitorData(force = false): Promise<string> {
  if (!force && visitorCache && visitorCache.expires > Date.now()) return visitorCache.vd;
  try {
    const r = await fetch("https://www.youtube.com/", { headers: { "User-Agent": YTM_UA }, signal: AbortSignal.timeout(15000) });
    const html = await r.text();
    const vd = /"visitorData":"([^"]+)"/.exec(html)?.[1] || "";
    if (vd) visitorCache = { vd, expires: Date.now() + 30 * 60 * 1000 };
    return vd;
  } catch { return visitorCache?.vd || ""; }
}
interface YtmClient { name: string; id: string; version: string; ua: string; host: string; model: string; os: string; osVersion: string; make: string }
const YTM_CLIENTS_FULL: YtmClient[] = [
  { name: "VISIONOS", id: "101", version: "1.02", ua: YTM_UA, host: "www", model: "RealityDevice17,1", os: "visionOS", osVersion: "26.5.23O471", make: "Apple" },
  { name: "IOS_PRODUCER", id: "92", version: "0.147.945", ua: "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)", host: "www", model: "iPhone16,2", os: "iPhone", osVersion: "18.3.2.22D82", make: "Apple" },
];
const YTM_CLIENTS_MUSIC: YtmClient[] = [
  { name: "ANDROID_MUSIC", id: "21", version: "7.27.52", ua: "com.google.android.apps.youtube.music/7.27.52 (Linux; U; Android 14) gzip", host: "music", model: "Pixel 8", os: "Android", osVersion: "14", make: "Google" },
  { name: "IOS_MUSIC", id: "26", version: "7.27.1", ua: "com.google.ios.youtubemusic/7.27.1 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)", host: "music", model: "iPhone16,2", os: "iPhone", osVersion: "18.3.2.22D82", make: "Apple" },
];
const YTM_CLIENTS_CAPPED: YtmClient[] = [
  { name: "IOS", id: "5", version: "20.10.4", ua: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)", host: "www", model: "iPhone16,2", os: "iPhone", osVersion: "18.3.2.22D82", make: "Apple" },
  { name: "ANDROID", id: "3", version: "20.10.38", ua: "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip", host: "www", model: "Pixel 8", os: "Android", osVersion: "14", make: "Google" },
];
function ytmPlayable(data: any): boolean {
  return data?.playabilityStatus?.status === "OK" &&
    !!data?.streamingData?.adaptiveFormats?.some((f: any) => f.url);
}
async function ytmPlayer(videoId: string, req: Request, signedIn: boolean, clients: YtmClient[]): Promise<any> {
  let last: any = null;
  for (const c of clients) {
    const origin = `https://${c.host}.youtube.com`;
    let retryVd = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const vd = retryVd || (await visitorData());
      const body = {
        context: { client: { clientName: c.name, clientVersion: c.version, deviceMake: c.make, deviceModel: c.model, userAgent: c.ua, osName: c.os, osVersion: c.osVersion, hl: "en", gl: "US", visitorData: vd } },
        videoId, contentCheckOk: true, racyCheckOk: true,
      };
      try {
        const res = await fetch(`${origin}/youtubei/v1/player?prettyPrint=false`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "User-Agent": c.ua, "X-YouTube-Client-Name": c.id, "X-YouTube-Client-Version": c.version, "X-Goog-Visitor-Id": vd, Origin: origin, ...(signedIn ? await ytmAuthHeaders(req, origin) : {}) },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20000),
        });
        const data: any = await res.json().catch(() => null);
        if (data) { data._via = c.name; data._signedIn = signedIn; }
        if (ytmPlayable(data)) return data;
        last = data || last;
        // Bot-check: retry once with the fresh visitorData YouTube put
        // in this very response (no homepage refetch), then next client.
        const fresh = data?.responseContext?.visitorData || "";
        if (data?.playabilityStatus?.status === "LOGIN_REQUIRED" && attempt === 0 && fresh && fresh !== vd) {
          retryVd = fresh;
          continue;
        }
        break;
      } catch (e) { last = last || { playabilityStatus: { status: "ERROR", reason: String((e as any)?.message || e) }, _via: c.name, _signedIn: signedIn }; break; }
    }
  }
  return last;
}
// Signed-in first (music clients for Bearer, full clients for cookie),
// then anonymous. A stale/invalid token must not blank playback: the
// old `ytmPlayer(signed) || ytmPlayer(anon)` never fell back because a
// failed player response is a truthy object.
async function ytmPlayerBest(videoId: string, req: Request): Promise<any> {
  const kind = ytmAuthKind(req);
  let signed: any = null;
  if (kind.bearer) {
    signed = await ytmPlayer(videoId, req, true, [...YTM_CLIENTS_MUSIC, ...YTM_CLIENTS_FULL]);
    if (ytmPlayable(signed)) return signed;
  } else if (kind.cookie) {
    signed = await ytmPlayer(videoId, req, true, YTM_CLIENTS_FULL);
    if (ytmPlayable(signed)) return signed;
  }
  const anon = await ytmPlayer(videoId, req, false, YTM_CLIENTS_FULL);
  return ytmPlayable(anon) ? anon : (anon || signed);
}
async function handleYtmPlayer(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const videoId = url.searchParams.get("videoId") || "";
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) return Response.json({ error: "bad videoId" }, { status: 400, headers: CORS });
  try {
    const data: any = await ytmPlayerBest(videoId, req);
    const sd = data?.streamingData || {};
    const audio = (sd.adaptiveFormats || []).filter((f: any) => f.mimeType?.startsWith("audio/") && f.url)
      .map((f: any) => ({ url: f.url, mimeType: f.mimeType, bitrate: f.bitrate || 0, itag: f.itag }));
    const muxed = (sd.formats || []).filter((f: any) => f.url).map((f: any) => ({ url: f.url, mimeType: f.mimeType, bitrate: f.bitrate || 0, itag: f.itag }));
    return Response.json({
      status: data?.playabilityStatus?.status || "UNKNOWN",
      reason: data?.playabilityStatus?.reason || null,
      via: data?._via || null,
      signedIn: !!data?._signedIn,
      auth: ytmAuthKind(req),
      title: data?.videoDetails?.title || null,
      author: data?.videoDetails?.author || null,
      lengthSeconds: Number(data?.videoDetails?.lengthSeconds) || 0,
      audio, muxed,
    }, { headers: { ...CORS, "Cache-Control": "no-store" } });
  } catch (e: any) {
    return Response.json({ error: String(e?.message || e) }, { status: 502, headers: CORS });
  }
}
async function handleYtmInnertube(req: Request): Promise<Response> {
  // Generic WEB_REMIX browse/search/next proxy for logged-in library.
  const url = new URL(req.url);
  const ep = url.searchParams.get("ep") || "";
  if (!["browse", "search", "next", "guide", "account/account_menu"].includes(ep)) {
    return Response.json({ error: "bad ep" }, { status: 400, headers: CORS });
  }
  let payload: any = {};
  try { payload = await req.json(); } catch {}
  payload.context = payload.context || { client: { clientName: "WEB_REMIX", clientVersion: "1.20241202.01.00", hl: "id", gl: "ID" } };
  try {
    const res = await fetch(`https://music.youtube.com/youtubei/v1/${ep}?prettyPrint=false`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": BROWSER_UA, Origin: "https://music.youtube.com", Referer: "https://music.youtube.com/", ...(await ytmAuthHeaders(req, "https://music.youtube.com")) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
    });
    let text = await res.text();
    // Stale token from a previous session must not blank the home shelves:
    // retry anonymous once on auth refusal.
    if ((res.status === 401 || res.status === 403) && (req.headers.get("authorization") || req.headers.get("x-ytm-cookie"))) {
      const retry = await fetch(`https://music.youtube.com/youtubei/v1/${ep}?prettyPrint=false`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": BROWSER_UA, Origin: "https://music.youtube.com", Referer: "https://music.youtube.com/" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20000),
      });
      if (retry.ok) { text = await retry.text(); return new Response(text, { status: 200, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } }); }
    }
    return new Response(text, { status: res.status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
  } catch (e: any) {
    return Response.json({ error: String(e?.message || e) }, { status: 502, headers: CORS });
  }
}

// googlevideo URLs are bound to the resolver egress IP, so phones get 403
// playing them directly; proxy itag 140 (AAC/mp4a, Safari-safe; opus 251
// is not playable in iOS Safari) with Range passthrough. Full-file
// clients first (VISIONOS/IOS_PRODUCER, see ladder above); when Vercel
// egress is bot-checked for a video, fall back to an Invidious instance
// proxy (302, bytes never touch Vercel quota), then Piped, then the
// PO-capped IOS/ANDROID clients as a partial-play last resort.
// Invidious fallback, ytify-style instance rotation (n-ce/ytify,
// GPL-3.0, getStreamData.ts): shuffle-probe public instances and
// 302 the phone to the first whose /latest_version serves itag 140.
// The instance API is never fetched from Vercel egress (403 there);
// latest_version is deterministic from the videoId, local=true keeps
// bytes on the instance proxy, zero Vercel transfer quota. Verified
// 21 Dec 2026 with Safari UA, Despacito kJQP7kiw5Fk head range 206
// audio/mp4: yt.chocolatemoo53.com, invi.susurrando.com,
// eu.yt.chocolatemoo53.com (invidious.f5.si 403, darkness timeout).
const INVIDIOUS_HOSTS = ["yt.chocolatemoo53.com", "invi.susurrando.com", "eu.yt.chocolatemoo53.com"];
async function invidiousStreamResponse(videoId: string): Promise<Response> {
  const hosts = [...INVIDIOUS_HOSTS].sort(() => Math.random() - 0.5);
  for (const host of hosts) {
    const u = `https://${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=140&local=true`;
    try {
      const probe = await fetch(u, {
        headers: { Range: "bytes=0-0", "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1" },
        redirect: "follow",
        signal: AbortSignal.timeout(6000),
      });
      try { await probe.body?.cancel(); } catch {}
      if (probe.status === 302 || probe.status === 200 || probe.status === 206) {
        return new Response(null, { status: 302, headers: { ...CORS, Location: u, "Cache-Control": "no-store" } });
      }
    } catch {}
  }
  // All probes failed from this egress; still 302 to the first host —
  // the phone's own IP/UA may pass where Vercel's did not.
  const u = `https://${INVIDIOUS_HOSTS[0]}/latest_version?id=${encodeURIComponent(videoId)}&itag=140&local=true`;
  return new Response(null, { status: 302, headers: { ...CORS, Location: u, "Cache-Control": "no-store" } });
}
// Verified 21 Dec 2026: only ducks.party + private.coffee answered;
// audioStreams is now empty (muxed only) and most videos bot-check
// (SignInConfirmNotBotException). Keep the dead hosts last with a
// short timeout, raced in parallel so fallback latency stays bounded.
const PIPED_HOSTS = ["pipedapi.ducks.party", "api.piped.private.coffee", "piped-api.codespace.cz", "pipedapi.darkness.services", "pipedapi.orangenet.cc", "pipedapi.owo.si"];
const pipedStreamCache = new Map<string, { url: string; expires: number; total?: number }>();
async function pipedStreamUrl(videoId: string): Promise<string | null> {
  const hit = pipedStreamCache.get(videoId);
  if (hit && hit.expires > Date.now()) return hit.url;
  const attempt = async (host: string): Promise<string> => {
    const r = await fetch(`https://${host}/streams/${videoId}`, { signal: AbortSignal.timeout(7000) });
    if (!r.ok) throw new Error(`piped ${host} HTTP ${r.status}`);
    const d: any = await r.json().catch(() => null);
    const audio = (d?.audioStreams || []).filter((s: any) => s.url && (s.mimeType || "").includes("mp4"))
      .sort((a: any, b: any) => (b.bitrate || 0) - (a.bitrate || 0))[0];
    // Exclude LBRY/Odysee entries: smallest-bitrate sort used to pick
    // them, their HEAD 401s with Content-Length 45, and the handler
    // then emitted Content-Range "bytes 0-1023/45" → Safari error.
    const muxed = (d?.videoStreams || []).filter((s: any) =>
      s.url && (s.mimeType || "").includes("mp4") && !s.videoOnly &&
      !/lbry/i.test(String(s.quality || "")) && !String(s.url).includes("odycdn.com"))
      .sort((a: any, b: any) => (parseInt(a.quality) || 9999) - (parseInt(b.quality) || 9999))[0];
    const pick = audio || muxed;
    if (!pick?.url) throw new Error(`piped ${host} no stream`);
    return pick.url;
  };
  try {
    const url = await Promise.any(PIPED_HOSTS.map(attempt));
    pipedStreamCache.set(videoId, { url, expires: Date.now() + 30 * 60 * 1000 });
    return url;
  } catch { return null; }
}
function ytmPickAudio(data: any): any | null {
  const fmts = (data?.streamingData?.adaptiveFormats || []).filter((f: any) => f.url);
  return fmts.find((f: any) => f.itag === 140) || fmts.find((f: any) => f.itag === 139)
    || fmts.filter((f: any) => f.mimeType?.startsWith("audio/mp4")).sort((a: any, b: any) => (b.bitrate || 0) - (a.bitrate || 0))[0]
    || null;
}
async function ytmServePick(req: Request, pick: any): Promise<Response | null> {
  // googlevideo 403s requests with no Range or an open-ended Range
  // (bytes=0-), which is exactly what iOS Safari sends after its
  // bytes=0-1 probe -> 502 JSON -> MEDIA_ERR_SRC_NOT_SUPPORTED (code 4).
  // Always ask upstream for a bounded range and answer 206 chunks;
  // Safari then walks the file with sequential range requests.
  const total = Number(pick.contentLength) || 0;
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") || "");
  const start = m ? Number(m[1]) : 0;
  const CHUNK = 1024 * 1024;
  let end = Math.min(m && m[2] ? Number(m[2]) : start + CHUNK - 1, start + CHUNK - 1);
  if (total > 0) end = Math.min(end, total - 1);
  if (end < start) return new Response(null, { status: 416, headers: { ...CORS, "Content-Range": `bytes */${total || "*"}` } });
  // Range header only works for early offsets; googlevideo wants the
  // range as a URL query param for later chunks (yt-dlp style).
  const sep = pick.url.includes("?") ? "&" : "?";
  // From the start, try the whole file in one upstream fetch (range
  // param, not header); fall back to a 1MiB chunk if googlevideo 403s.
  let up: Response | null = null;
  let servedEnd = end;
  if (start === 0 && total > 0 && (!m || !m[2])) {
    const full = await fetch(`${pick.url}${sep}range=0-${total - 1}`, { signal: AbortSignal.timeout(30000) }).catch(() => null);
    if (full?.ok) { up = full; servedEnd = total - 1; }
  }
  if (!up) up = await fetch(`${pick.url}${sep}range=${start}-${end}`, { signal: AbortSignal.timeout(30000) }).catch(() => null);
  if (!up || !up.ok) return null; // caller falls through to next source
  const h = new Headers({ ...CORS, "Content-Type": "audio/mp4", "Accept-Ranges": "bytes", "Cache-Control": "no-store" });
  const len = Number(up.headers.get("content-length")) || (servedEnd - start + 1);
  h.set("Content-Length", String(len));
  h.set("Content-Range", `bytes ${start}-${start + len - 1}/${total || "*"}`);
  if (req.method === "HEAD") { try { await up.body?.cancel(); } catch {} return new Response(null, { status: 206, headers: h }); }
  return new Response(up.body, { status: 206, headers: h });
}
// Anonymous pick cache: Safari walks a song in 1MiB Range chunks and
// every chunk used to re-run the whole player ladder, multiplying
// bot-check pressure on the egress IP. Signed picks are not cached.
const ytmPickCache = new Map<string, { pick: any; expires: number }>();
async function handleYtmStream(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const videoId = url.searchParams.get("videoId") || "";
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) return Response.json({ error: "bad videoId" }, { status: 400, headers: CORS });
  try {
    const kind = ytmAuthKind(req);
    const cached = !kind.bearer && !kind.cookie ? ytmPickCache.get(videoId) : undefined;
    let data: any = null;
    let pick: any = cached && cached.expires > Date.now() ? cached.pick : null;
    if (!pick) {
      data = await ytmPlayerBest(videoId, req);
      pick = ytmPickAudio(data);
      if (pick && !kind.bearer && !kind.cookie) {
        ytmPickCache.set(videoId, { pick, expires: Date.now() + 30 * 60 * 1000 });
      }
    }
    if (pick) {
      const served = await ytmServePick(req, pick);
      if (served) return served;
    }
    const inv = await invidiousStreamResponse(videoId);
    if (inv) return inv;
    const pipedResp = await pipedStreamResponse(req, videoId).catch(() => null);
    if (pipedResp) return pipedResp;
    if (!pick) {
      // PO-capped clients last: partial play beats nothing, but only
      // after every full-file source above has failed.
      const capped: any = await ytmPlayer(videoId, req, false, YTM_CLIENTS_CAPPED);
      const cappedPick = ytmPickAudio(capped);
      if (cappedPick) {
        const served = await ytmServePick(req, cappedPick);
        if (served) return served;
      }
    }
    if (cached) ytmPickCache.delete(videoId);
    return Response.json({ error: data?.playabilityStatus?.reason || "no stream" }, { status: 502, headers: CORS });
  } catch (e: any) {
    return Response.json({ error: String(e?.message || e) }, { status: 502, headers: CORS });
  }
}

async function pipedStreamResponse(req: Request, videoId: string): Promise<Response | null> {
  const pipedUrl = await pipedStreamUrl(videoId).catch(() => null);
  if (pipedUrl) {
    const range = req.headers.get("range");
    const up = await fetch(pipedUrl, { headers: range ? { Range: range } : {}, signal: AbortSignal.timeout(30000) }).catch(() => null);
    if (up && (up.ok || up.status === 206)) {
      const h = new Headers({ ...CORS, "Accept-Ranges": "bytes", "Cache-Control": "no-store" });
      h.set("Content-Type", up.headers.get("content-type") || "video/mp4");
      const cl = up.headers.get("content-length"); if (cl) h.set("Content-Length", cl);
      // Piped proxy sends a broken Content-Range (relative end/total);
      // synthesize a correct one from the requested start + length.
      // Only trust a total that is actually larger than the chunk:
      // a failed HEAD once supplied total=45 for a 1024-byte chunk.
      if (up.status === 206 && range) {
        const sm = /^bytes=(\d+)-/.exec(range);
        const len = Number(cl) || 0;
        if (sm && len > 0) {
          const s = Number(sm[1]);
          let total = pipedStreamCache.get(videoId)?.total || 0;
          if (!(total > s + len - 1)) {
            const head = await fetch(pipedUrl, { method: "HEAD", signal: AbortSignal.timeout(15000) }).catch(() => null);
            total = head?.ok ? Number(head.headers.get("content-length")) || 0 : 0;
            const e = pipedStreamCache.get(videoId); if (e && total > s + len - 1) e.total = total;
          }
          h.set("Content-Range", `bytes ${s}-${s + len - 1}/${total > s + len - 1 ? total : "*"}`);
        }
      }
      if (req.method === "HEAD") { try { await up.body?.cancel(); } catch {} return new Response(null, { status: up.status, headers: h }); }
      return new Response(up.body, { status: up.status, headers: h });
    }
    pipedStreamCache.delete(videoId);
  }
  return null;
}
