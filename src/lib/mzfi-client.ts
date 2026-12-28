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

// Search mzfi for a movie by title. Candidates are verified against the
// expected year + duration BEFORE play: the catalog holds same-title films
// ("The Lion King" 1994 AND 2019 — items carry releaseDate + duration in
// seconds), so title-only matching plays the wrong film.
async function searchMzfi(
  token: string,
  title: string,
  year?: string,
  runtimeMin?: number
): Promise<{ subjectId: string; detailPath: string; title: string } | null> {
  try {
    const res = await fetch(`${MZFI_BASE}/wefeed-h5api-bff/subject/search`, {
      method: "POST",
      credentials: "omit", // mzfi.me proxy returns ACAO:* — credentialed calls are blocked
      headers: {
        ...mzfiHeaders(token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ keyword: title, page: 1, perPage: 10 }),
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
    const norm = (s: string) => s.toLowerCase().replace(/\[[^\]]*\]|\([^)]*\)/g, "").replace(/[^a-z0-9]/g, "").replace(/(19|20)\d{2}$/g, "");
    const wantNorm = norm(title);
    const exact = items.filter((item: any) => norm(item.title || "") === wantNorm);
    if (exact.length === 0) {
      mdbg(`search: no match for "${title}" in ${items.length} items: ${items.slice(0, 4).map((i: any) => i.title).join(" | ")}`);
      return null;
    }

    // Disambiguate exact-title candidates by YEAR (+40) and DURATION (+50):
    // a candidate whose releaseDate year or duration conflicts with the
    // TMDB data is only used when nothing clean remains.
    const wantYear = year ? Number((year.match(/(19|20)\d{2}/) || [])[0]) || 0 : 0;
    const wantSec = runtimeMin && runtimeMin > 0 ? runtimeMin * 60 : 0;
    type Cand = { item: any; score: number; conflicts: string[] };
    const scored: Cand[] = exact.map((item: any) => {
      let score = 100;
      const conflicts: string[] = [];
      const candYear = Number(((String(item.releaseDate || "")).match(/(19|20)\d{2}/) || [])[0]) || 0;
      if (wantYear > 0 && candYear > 0) {
        if (Math.abs(candYear - wantYear) <= 1) score += 40;
        else conflicts.push(`year ${candYear}≠${wantYear}`);
      }
      const candSec = Number(item.duration || 0);
      if (wantSec > 0 && candSec > 0) {
        const diff = Math.abs(candSec - wantSec);
        if (diff <= Math.max(300, 0.12 * wantSec)) score += 50;
        else conflicts.push(`dur ${Math.round(candSec / 60)}m≠${runtimeMin}m`);
      }
      return { item, score, conflicts };
    });
    // Hard-reject conflicting candidates: this browser path is movies-only,
    // and a same-title different-year film is exactly the "wrong film" bug.
    // Returning null lets the chain fall through to vidlink/lk21 (TMDB-ID
    // matched). The player-side duration guard still verifies whatever plays.
    const clean = scored.filter((c) => c.conflicts.length === 0).sort((a, b) => b.score - a.score);
    const chosen = clean[0];
    if (!chosen) {
      const why = scored[0]?.conflicts.join("; ") || "no exact title";
      mdbg(`search: rejected (${why}) — no verified match`);
      return null;
    }
    const best = chosen.item;
    if (scored.length > 1) {
      mdbg(`search: disambiguated ${scored.length} same-title items → "${best.title}" (score ${chosen.score}, year ${String(best.releaseDate || "").slice(0, 4) || "?"}, dur ${Math.round((Number(best.duration) || 0) / 60)}m)`);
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
  episode: number,
  runtimeMin?: number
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
    // TEASER FILTER (owner bug report 2026-12-27): when the full film is
    // geo-locked/unavailable, mzfi still answers hasResource:true with ONE
    // ~22-second teaser stream (resolutions:"", id:"1" → we labeled it
    // "1p"). Each stream carries its own `duration` (seconds), so reject
    // entries far shorter than the expected runtime before they reach the
    // player: keep only streams ≥ 25% of expected (or ≥ 5 min when the
    // expected runtime is unknown — no feature/episode teaser is that long).
    const wantSec = runtimeMin && runtimeMin > 0 ? runtimeMin * 60 : 0;
    let teaserSkipped = 0;
    for (const s of streams) {
      if (!s.url) continue;
      const sd = Number(s.duration || 0);
      const isTeaser =
        sd > 0 && wantSec > 0
          ? sd < Math.max(120, 0.25 * wantSec)
          : sd > 0 && sd < 300;
      if (isTeaser) {
        teaserSkipped++;
        mdbg(`play: skip teaser stream id=${s.id} (${Math.round(sd)}s vs ${runtimeMin || "?"}m)`);
        continue;
      }
      // Quality label: only a numeric resolutions value (144-2160) is a
      // height; id:"1" must never render as "1p".
      const res = String(s.resolutions || "").trim();
      sources.push({
        quality: /^\d{3,4}$/.test(res) && Number(res) >= 144 ? `${res}p` : "Auto",
        url: s.url, // direct URL — SW injects Referer: mzfi.me
        provider: "mzfi (bcdnxw)",
        type: "mp4",
      });
    }
    if (teaserSkipped > 0 && sources.length === 0) {
      mdbg(`play: all ${teaserSkipped} stream(s) were teasers — full film unavailable here`);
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
    // runtime → Worker teaser filter (sub-25%-of-runtime and id:"1"
    // no-resolution streams are rejected server-side too).
    const rtParam = `&runtime=${runtimeMin && runtimeMin > 0 ? runtimeMin : 0}`;
    const workerUrl = isStatic
      ? `${CDN_PROXY_URL}/mzfi-play?subjectId=${subjectId}&detailPath=${detailPath}&token=${encodeURIComponent(token)}&kind=${kind}${rtParam}`
      : `/mzfi-play?subjectId=${subjectId}&detailPath=${detailPath}&token=${encodeURIComponent(token)}&kind=${kind}${rtParam}&XTransformPort=3003`;

    const res = await fetch(workerUrl, { credentials: "omit" });
    const result = await res.json();
    const allSources = result?.sources || [];
    // CLIENT-SIDE TEASER GUARD (owner bug 2026-12-28, "1p = 22 detik"):
    // the Worker edge-caches responses for 5h, so a pre-fix cached payload
    // can still contain the teaser labeled "1p". Drop any numeric quality
    // below 144 ("1p", "2p"...) right here — cache-proof, deploy-order
    // independent. "Auto" passes (unknown height, verified by the player's
    // duration guard).
    const sources = allSources.filter((s: any) => {
      const q = parseInt(String(s.quality || ""), 10);
      if (Number.isFinite(q) && q > 0 && q < 144) {
        console.log("[MZFI] Worker play: dropping teaser-quality source " + s.quality);
        return false;
      }
      return true;
    });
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
  episode: number = 1,
  runtime?: number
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

    const searchResult = await searchMzfi(token, title, year, runtime);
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
      episode,
      runtime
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
