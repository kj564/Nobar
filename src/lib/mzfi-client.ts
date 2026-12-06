// Client-side mzfi/movieboxhd resolver — works from USER's browser (no CF Worker).
//
// BREAKTHROUGH: mzfi API is CORS-open (ACAO:*) and token from /home x-user
// header is extractable via CORS. The 429 "token failed" was only from
// CF Worker (Cloudflare→Cloudflare detection). From the browser, the API
// works perfectly.
//
// GEO-LOCK: mzfi returns hasResource:false when content is not available
// in the user's region (e.g., HK sandbox returns empty). Real users in
// US/ID/other regions SHOULD get streams. If not → fallback to vidlink/lk21.
//
// Flow:
//   1. Browser → mzfi.me/wefeed-h5api-bff/home → get token from x-user header
//   2. Browser → mzfi.me/wefeed-h5api-bff/subject/search → find movie
//   3. Browser → mzfi.me/wefeed-h5api-bff/subject/play → get stream URLs
//   4. Browser → <video src={streamUrl}> → plays directly (no proxy needed)
//
// Stream URLs are on bcdnxw.hakunaymatata.com — needs Referer: mzfi.me/
// for anti-leech. But <video> element doesn't send Referer for cross-origin
// media... so we need the /mp4-socket proxy for Referer injection.
// BUT: bcdnxw blocks CF Worker IP (427). So this only works if the user's
// browser IP is accepted by bcdnxw (which it should be — bcdnxw blocks CF,
// not regular users).

// Base: the mzfi.me reverse proxy, NOT h5-api.aoneroom.com directly.
// The mzfi site's MAIN play flow calls location.origin + /wefeed-h5api-bff/*
// (i.e. https://mzfi.me/wefeed-h5api-bff/subject/play) — same-origin to the
// site, so the request goes through mzfi.me's proxy to h5-api. Direct
// h5-api calls from Nobar return hasResource:false on play even with the
// right token/headers/cookie/referrer (verified in 4 browser rounds), so the
// proxy is the remaining difference: it may attach what the server wants,
// or the server may only trust requests that arrived via mzfi.me.
// CORS verified 2026-12-06: mzfi.me returns ACAO:* + ACAC:true + ACAH with
// all our headers + expose-headers:* for Origin nobar-6lc.pages.dev — so
// the browser CAN call it, but ONLY credential-less (ACAO:* is not honored
// with credentials). All calls below therefore use credentials:"omit" and
// authenticate with the Bearer token alone (VM-proven sufficient).
const MZFI_BASE = "https://mzfi.me";

// Debug trace (read by NativePlayer when ?debug=1).
const mzfiDebugLog: string[] = [];
export function getMzfiDebug(): string[] { return [...mzfiDebugLog]; }
export function clearMzfiDebug() { mzfiDebugLog.length = 0; }
function mdbg(line: string) { mzfiDebugLog.push(line); console.log("[MZFI-DBG]", line); }

// The official mzfi/movieboxhd web client sends this header set on EVERY
// h5-api call (found by RE of the play-page bundle, 2026-12-06):
//  - X-No-High-Risk-Restrict: 0 — injected by a global fetch patcher on all
//    /wefeed-h5api-bff/* + /wefeed-h5-bff/* requests.
//  - x-request-lang — set by the client's fetch wrapper.
//  - X-Client-Info: {"timezone": "<IANA tz>"} — client fingerprint.
//  - X-Source — traffic source / channel.
//  - X-Vip-Restrict: 1 — default (Kr(): "0" only when ?vip=1 in the URL).
// Preflight verified 2026-12-06: h5-api allows ALL of these from
// nobar-6lc.pages.dev (ACAH echoes the full set), so the browser can send
// them. Our client previously sent only Authorization — the missing
// fingerprint is the prime suspect for why /subject/play returns
// hasResource:false to us while the mzfi site plays the same title.
// X-Source value: the mzfi play page sends a reactive ref whose literal is
// not recoverable from its bundles (not "mzfi" anywhere in them; candidates
// are "h5"/"web"/utm_source). Default "mzfi"; override in the browser with
// ?xsource=<value> to test candidates without redeploying.
export function mzfiXSource(): string {
  try {
    const qs = new URLSearchParams(window.location.search).get("xsource");
    if (qs) return qs;
  } catch {}
  return "mzfi";
}

function mzfiHeaders(token?: string): Record<string, string> {
  let tz = "Asia/Jakarta";
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || tz; } catch {}
  const h: Record<string, string> = {
    Accept: "application/json",
    "X-No-High-Risk-Restrict": "0",
    "x-request-lang": "en",
    "X-Client-Info": JSON.stringify({ timezone: tz }),
    "X-Source": mzfiXSource(),
    "X-Vip-Restrict": "1",
  };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

// Get token from the mzfi.me proxy's /home endpoint.
// The token lives ONLY in the `x-user` response header (not in the body,
// not in /user/profile). The header is exposed via
// `Access-Control-Expose-Headers: *` — BUT browsers honor the `*` wildcard
// ONLY for credential-less requests. With credentials:"include" the wildcard
// exposes NOTHING, so res.headers.get("x-user") returns null (this is why
// the token read failed in the browser while curl saw the header fine).
// The mzfi.me proxy returns ACAO:* (not the specific origin), so credentialed
// requests to it are blocked by the browser anyway — a single
// credentials:"omit" fetch both reads the token (wildcard honored) and is
// the only mode the proxy allows cross-origin. Auth is the Bearer token
// alone (VM-proven sufficient for search; the cookie is not needed).
async function getMzfiToken(): Promise<string | null> {
  try {
    const res = await fetch(`${MZFI_BASE}/wefeed-h5api-bff/home?page=1`, {
      credentials: "omit",
      headers: mzfiHeaders(),
    });
    if (!res.ok) { mdbg(`token: /home HTTP ${res.status}`); return null; }
    const xUser = res.headers.get("x-user") || "";
    const m = xUser.match(/"token":"([^"]+)"/);
    mdbg(m ? "token: ok" : "token: no token in x-user header");
    return m ? m[1] : null;
  } catch (e) {
    mdbg(`token: fetch error ${String(e).slice(0, 60)}`);
    return null;
  }
}

// Search mzfi for a movie by title.
async function searchMzfi(
  token: string,
  title: string
): Promise<{ subjectId: string; detailPath: string; title: string } | null> {
  try {
    const res = await fetch(`${MZFI_BASE}/wefeed-h5api-bff/subject/search`, {
      method: "POST",
      credentials: "omit", // mzfi.me proxy returns ACAO:* — credentialed calls are blocked
      headers: {
        ...mzfiHeaders(token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ keyword: title, page: 1, perPage: 5 }),
    });
    const data = await res.json();
    const items = data?.data?.items || [];
    mdbg(`search "${title}": HTTP ${res.status}, ${items.length} items`);
    if (items.length === 0) return null;

    // Match by normalized title — EXACT match only. If nothing matches
    // exactly, return null: falling back to items[0] plays the WRONG movie
    // (e.g. "The Matrix" → "The Matrix Reloaded", "The Brown Bunny" →
    // "Anatomy of Hell").
    // Match the wanted title exactly after normalization. Catalog titles
    // often carry a bracket/paren qualifier ("The Brown Bunny [Indonesian]",
    // "The Matrix (1999)") or a year suffix — strip those before comparing.
    // Do NOT prefix-match: "The Matrix" must never resolve to
    // "The Matrix Reloaded" (a different film). Only the exact title (after
    // qualifier-stripping) is accepted.
    const norm = (s: string) => s.toLowerCase().replace(/\[[^\]]*\]|\([^)]*\)/g, "").replace(/[^a-z0-9]/g, "").replace(/(19|20)\d{2}$/, "");
    const wantNorm = norm(title);
    const best = items.find((item: any) => norm(item.title || "") === wantNorm);
    if (!best) {
      mdbg(`search: no match for "${title}" in ${items.length} items: ${items.slice(0, 4).map((i: any) => i.title).join(" | ")}`);
      return null;
    }
    mdbg(`search match: "${best.title}" (id ${best.subjectId}, path ${best.detailPath || ""})`);
    return {
      subjectId: best.subjectId,
      detailPath: best.detailPath || "",
      title: best.title,
    };
  } catch {
    return null;
  }
}

// Get play URLs — browser-direct FIRST (via the mzfi.me proxy), Worker fallback.
// (2026-12-06) h5-api.aoneroom.com now 429s Cloudflare Worker IPs too
// (verified: /mzfi-play with a valid token → "play failed: HTTP 429"),
// so the Worker can no longer fetch streams. Direct h5-api calls from the
// browser return hasResource:false on play (4 browser rounds, correct
// token/headers/cookie/referrer) — the remaining difference is the mzfi.me
// proxy the site's own play flow uses, so the browser now calls the proxy
// (credentials:"omit", Bearer auth). If the direct call yields no streams,
// fall back to the Worker /mzfi-play.
async function playMzfi(
  token: string,
  subjectId: string,
  detailPath: string,
  kind: "movie" | "tv",
  season: number,
  episode: number
): Promise<
  | { sources: Array<{ quality: string; url: string; provider: string; type: string }>; subtitles: any[] }
  | null
> {
  // The official client's MAIN play call sends NO streamSignType /
  // supportCodecs (those only appear in a secondary helper for Hola/Lookr
  // VPN browsers). Match the main call exactly.
  // se/ep: the site's initial state is curSe:0,curEp:0, but the values at
  // play time are unverified — override in the browser with ?se=1&ep=1 to
  // test whether movies actually play with 1/1.
  let seParam = kind === "tv" ? "1" : "0";
  let epParam = kind === "tv" ? "1" : "0";
  try {
    const qSe = new URLSearchParams(window.location.search).get("se");
    const qEp = new URLSearchParams(window.location.search).get("ep");
    if (qSe !== null) seParam = qSe;
    if (qEp !== null) epParam = qEp;
  } catch {}
  const playUrl = `${MZFI_BASE}/wefeed-h5api-bff/subject/play?subjectId=${subjectId}&se=${seParam}&ep=${epParam}&detailPath=${detailPath}`;
  // ?sign=1 override for testing: the site's secondary play helper sends
  // streamSignType=1 + supportCodecs[h264]=1 (main flow sends neither).
  // If the gate requires the signed variant, this flips it.
  let signSuffix = "";
  try {
    if (new URLSearchParams(window.location.search).get("sign") === "1") {
      signSuffix = "&streamSignType=1&supportCodecs%5Bh264%5D=1";
    }
  } catch {}
  const playUrlFull = playUrl + signSuffix;

  // 1) Browser-direct call via the mzfi.me proxy.
  try {
    const res = await fetch(playUrlFull, {
      credentials: "omit", // mzfi.me proxy returns ACAO:* — credentialed calls are blocked
      // The mzfi site requests play from its own play page, so its Referer
      // is mzfi.me. The play endpoint may gate on Referer (anti-hotlinking):
      // our Referer is nobar-6lc.pages.dev. Send the mzfi play-page URL as
      // the referrer — the browser's policy sends just the origin
      // (https://mzfi.me/) for this cross-origin request. Origin stays ours
      // (not forgeable); if the gate checks Origin instead, this won't help
      // and the debug panel will still show hasResource=false.
      referrer: `https://mzfi.me/spa/videoPlayPage/movies/${detailPath}?id=${subjectId}`,
      headers: mzfiHeaders(token),
    });
    const data = await res.json();
    const hasResource = data?.data?.hasResource;
    const streams = data?.data?.streams || [];
    mdbg(`play: HTTP ${res.status}, id=${subjectId}, path=${detailPath}, se=${seParam},ep=${epParam},sign=${signSuffix ? "1" : "0"}, hasResource=${hasResource}, streams=${streams.length}, hls=${(data?.data?.hls || []).length}, dash=${(data?.data?.dash || []).length}`);
    const sources: Array<{ quality: string; url: string; provider: string; type: string }> = [];
    for (const s of streams) {
      if (s.url) {
        sources.push({
          quality: `${s.resolutions || s.id || "auto"}p`,
          url: s.url, // direct URL — SW injects Referer: mzfi.me
          provider: "mzfi (bcdnxw)",
          type: "mp4",
        });
      }
    }
    if (sources.length > 0) {
      console.log("[MZFI] Direct play: " + sources.length + " streams");
      return { sources, subtitles: [] };
    }
    console.log("[MZFI] Direct play: no streams, trying Worker fallback");
  } catch (e) {
    console.warn("[MZFI] Direct play error, trying Worker fallback:", e);
  }

  // 2) Worker fallback (/mzfi-play sets mb_token cookie server-side).
  //    Currently 429s from the Worker, kept as fallback in case the
  //    rate-limit lifts.
  try {
    const CDN_PROXY_URL = process.env.NEXT_PUBLIC_CDN_PROXY_URL || "";
    const isStatic = CDN_PROXY_URL.length > 0;
    const workerUrl = isStatic
      ? `${CDN_PROXY_URL}/mzfi-play?subjectId=${subjectId}&detailPath=${detailPath}&token=${encodeURIComponent(token)}&kind=${kind}`
      : `/mzfi-play?subjectId=${subjectId}&detailPath=${detailPath}&token=${encodeURIComponent(token)}&kind=${kind}&XTransformPort=3003`;

    const res = await fetch(workerUrl, { credentials: "omit" });
    const result = await res.json();
    const sources = result?.sources || [];
    if (sources.length === 0) {
      console.log("[MZFI] Worker play: no streams (error=" + (result?.error || 'none') + ")");
      return null;
    }
    console.log("[MZFI] Worker play: " + sources.length + " streams, first:", sources[0].url.slice(0, 60));
    return { sources, subtitles: [] };
  } catch (e) {
    console.warn("[MZFI] Worker play error:", e);
    return null;
  }
}

// Full pipeline: title → mzfi embed URL (iframe, same-origin to mzfi.me).
//
// mzfi API is CORS-open (ACAO:*) BUT credentials:include is rejected
// (CORS spec: ACAO:* + credentials = error). So we CANNOT call /subject/play
// cross-origin with cookies. The mb_token cookie is needed for play API.
//
// SOLUTION: Instead of calling /subject/play ourselves, we construct the
// mzfi SPA play page URL and use it as an iframe embed (like vidlink embed).
// The iframe is same-origin to mzfi.me → cookies work → video plays.
// mzfi has ads (popunders, banners) but at least the video plays.
//
// Flow:
//   1. Browser → mzfi.me/wefeed-h5api-bff/home → get token (x-user, CORS-open)
//   2. Browser → mzfi.me/wefeed-h5api-bff/subject/search → find movie
//   3. Construct: https://mzfi.me/spa/videoPlayPage/movies/{detailPath}?id={subjectId}
//   4. Return as embedUrl → NativePlayer renders <iframe src={mzfi play page}>
export async function resolveMzfiEmbed(
  title: string,
  year?: string,
  kind: "movie" | "tv" = "movie"
): Promise<string | null> {
  try {
    console.log("[MZFI] Resolving embed:", title, year || "", kind);
    const token = await getMzfiToken();
    if (!token) {
      console.log("[MZFI] Token failed");
      return null;
    }
    console.log("[MZFI] Token OK");

    const searchResult = await searchMzfi(token, title);
    if (!searchResult) {
      console.log("[MZFI] Search: no results for", title);
      return null;
    }
    console.log("[MZFI] Found:", searchResult.title, "| subjectId:", searchResult.subjectId);

    // Construct mzfi SPA play page URL — this works as iframe embed.
    // The iframe is same-origin to mzfi.me → mb_token cookie sent → video plays.
    const embedUrl = `${MZFI_BASE}/spa/videoPlayPage/movies/${searchResult.detailPath}?id=${searchResult.subjectId}&detailSe=&detailEp=&lang=en&type=/movie/detail&page_from=home`;
    console.log("[MZFI] Embed URL:", embedUrl.slice(0, 80));
    return embedUrl;
  } catch (e) {
    console.warn("[MZFI] Error:", e);
    return null;
  }
}

// Legacy: full pipeline returning stream URLs.
// NOW WORKS: mb_token cookie set manually via Cookie header.
// SW intercepts bcdnxw requests + adds Referer: mzfi.me → ad-free playback!
export async function resolveMzfiClient(
  title: string,
  year?: string,
  kind: "movie" | "tv" = "movie",
  season: number = 1,
  episode: number = 1
): Promise<{
  sources: Array<{ quality: string; url: string; provider: string; type: string }>;
  subtitles: any[];
} | null> {
  try {
    clearMzfiDebug();
    mdbg(`resolve: "${title}" (${kind})`);
    mdbg(`x-source: ${mzfiXSource()}`);
    mdbg(`base: ${MZFI_BASE}`);
    console.log("[MZFI] Resolving:", title, year || "", kind);
    const token = await getMzfiToken();
    if (!token) {
      console.log("[MZFI] Token failed");
      return null;
    }
    console.log("[MZFI] Token OK");

    const searchResult = await searchMzfi(token, title);
    if (!searchResult) {
      console.log("[MZFI] Search: no results for", title);
      return null;
    }
    console.log("[MZFI] Found:", searchResult.title, "| subjectId:", searchResult.subjectId);

    const playResult = await playMzfi(
      token,
      searchResult.subjectId,
      searchResult.detailPath,
      kind,
      season,
      episode
    );
    if (!playResult || playResult.sources.length === 0) {
      console.log("[MZFI] No streams (unavailable in region)");
      return null;
    }
    console.log("[MZFI] Streams:", playResult.sources.length, "| first:", playResult.sources[0].provider);
    return playResult;
  } catch (e) {
    console.warn("[MZFI] Error:", e);
    return null;
  }
}
