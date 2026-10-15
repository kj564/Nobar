// ─────────────────────────────────────────────────────────────────────
// Nobar LK21 Resolver — Bun mini-service (port 3004)
//
// Reverse-engineered flow for lk21official.fun → putarin.biz → HLS stream.
//
// ARCHITECTURE:
//   Browser → this resolver (small JSON, ~1KB) → putarin HLS URL
//   Browser → putarin.biz/api/hls + lowhls9.stream121.space (direct, CORS-open)
//
// The resolver does the heavy lifting (HTML scraping + AES-256-GCM
// decryption) and returns a single HLS URL. The browser then plays the
// HLS stream DIRECTLY from putarin/lowhls9 (CORS-open, zero proxy
// egress, ad-free).
//
// ENDPOINTS:
//   GET /lk21/resolve?title={title}&year={year}&kind=movie|tv
//     → { sources: [{quality, url, provider, type}], subtitles: [] }
//   GET /lk21/search?q={query}
//     → { results: [{slug, title, url, year}] }
//   GET /lk21/health
//     → { ok: true, version: "1.0.0" }
//
// REVERSE-ENGINEERING DETAILS (see worklog.md for full write-up):
//
//   1. lk21 domain: lk21official.fun (CF-free mirror; tv12.lk21official.cc
//      is behind CF "managed challenge" and can't be scraped server-side).
//
//   2. Search: GET https://lk21official.fun/?s={query} → HTML with
//      <a href="https://lk21official.fun/{slug}/"> links. Slugs are
//      title-based (e.g., "inception", "spider-man-2").
//
//   3. Movie detail: GET https://lk21official.fun/{slug}/ → HTML with
//      an <iframe src="https://putarin.biz/e/{code}"> inside .lo-player.
//      The {code} is the putarin video ID (e.g., "Ad4wEK3tUb").
//
//   4. Player config (ENCRYPTED): GET https://putarin.biz/e/{code} →
//      HTML with an inline <script> setting window.__PX = {n, d, v}:
//        n = nonce (24-char hex), used as the /api/pk lookup key
//        d = base64 ciphertext (first 12 bytes = AES-GCM IV, rest = ct)
//        v = version ("33")
//
//   5. Key fetch: GET https://putarin.biz/api/pk?n={n} → 64-char hex
//      string = 32-byte AES-256 key.
//
//   6. Decrypt: AES-256-GCM with WebCrypto. importKey('raw', hexKey),
//      decrypt({name:'AES-GCM', iv: first12bytes}, key, rest).
//      Result = JSON: {file, type, image, key, color}.
//        file = "/api/hls?t={JWT}"  (relative to putarin.biz)
//        type = "hls"
//        image = poster URL (static.anipop.xyz/poster/movie/{id}.jpg)
//
//   7. JWT payload (base64-decoded middle segment):
//        {"c":"Ad4wEK3tUb","w":83009,"ws":21600}
//        c = video code, w = watch ID, ws = TTL seconds (21600 = 6h)
//
//   8. HLS playlist: GET https://putarin.biz/api/hls?t={JWT} →
//      application/vnd.apple.mpegurl, ~162KB for a full movie.
//      Segment URLs are protocol-relative: //lowhls9.stream121.space/...
//
//   9. CORS: putarin.biz/api/hls → Access-Control-Allow-Origin: *
//             lowhls9.stream121.space → Access-Control-Allow-Origin: *
//      → Browser plays DIRECTLY via hls.js. Zero proxy egress.
//
//   10. No ads in the stream itself — the ads are in the putarin embed
//       page's JS (Clickadu/Galaksion), which we never execute. We only
//       fetch the encrypted config + the m3u8, both ad-free.
// ─────────────────────────────────────────────────────────────────────

const PORT = 3004;
const LK21_BASE = "https://lk21official.fun";
const PUTARIN_BIZ = "https://putarin.biz";
const PUTARIN_XYZ = "https://putarin.xyz";

const UA =
  "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Mobile Safari/537.36";
const HEADERS = {
  "User-Agent": UA,
  "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8",
};

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json",
};

// ─── Helpers ──────────────────────────────────────────────────────────

async function fetchText(url: string, referer?: string): Promise<string> {
  const res = await fetch(url, {
    headers: referer ? { ...HEADERS, Referer: referer } : HEADERS,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

// base64 → Uint8Array (handles URL-safe chars + JSON-escaped slashes)
function b64ToBytes(s: string): Uint8Array {
  const clean = s.replace(/\\\//g, "/").replace(/-/g, "+").replace(/_/g, "/");
  const b = atob(clean);
  const u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return u;
}

// hex string → Uint8Array
function hexToBytes(s: string): Uint8Array {
  const u = new Uint8Array(s.length >> 1);
  for (let i = 0; i < u.length; i++) {
    u[i] = parseInt(s.substr(i << 1, 2), 16);
  }
  return u;
}

// ─── Step 1+2: Search lk21 ────────────────────────────────────────────
// Returns array of {slug, title, url, year?}. The slug is the URL path
// segment (e.g., "inception") used to build the detail-page URL.
async function searchLk21(query: string): Promise<
  Array<{ slug: string; title: string; url: string; year?: string }>
> {
  const html = await fetchText(
    `${LK21_BASE}/?s=${encodeURIComponent(query)}`
  );
  const results: Array<{ slug: string; title: string; url: string; year?: string }> = [];
  const seen = new Set<string>();

  // Match: <a href="https://lk21official.fun/{slug}/" ...>
  // Skip: /genre/, /country/, /year/, /abjad/, /category/, /tag/, /page/, /search/, /feed/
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
    // Title = slug with dashes → spaces, title-cased. lk21 doesn't put
    // the year in the search result URL, so we fetch the detail page to
    // confirm the year when matching.
    const title = slug.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    results.push({ slug, title, url: `${LK21_BASE}/${slug}/` });
  }
  return results;
}

// ─── Step 3: Fetch movie detail page, extract putarin embed code ──────
// Returns the video code AND the putarin base URL. Some movies use
// putarin.biz, others use putarin.xyz — both serve the same player
// software with identical __PX encryption, so we detect which domain
// the iframe points to and use it for all subsequent API calls.
async function extractPutarinCode(
  movieUrl: string
): Promise<{ code: string; base: string } | null> {
  const html = await fetchText(movieUrl, LK21_BASE + "/");
  // The iframe is inside <div class="lo-player">:
  //   <iframe src="https://putarin.{biz|xyz}/e/{code}" ...>
  const m = html.match(
    /src="(https?:\/\/putarin\.(biz|xyz)\/e\/([A-Za-z0-9_-]+))"/
  );
  if (!m) return null;
  const domain = m[2];
  const base = domain === "xyz" ? PUTARIN_XYZ : PUTARIN_BIZ;
  return { code: m[3], base };
}

// ─── Step 4: Fetch putarin embed, extract __PX blob ──────────────────
async function extractPXBlob(code: string, base: string): Promise<{ n: string; d: string }> {
  const html = await fetchText(
    `${base}/e/${code}`,
    `${base}/`
  );
  // The inline script: window.__PX={"n":"...","d":"...","v":"33"};
  // The d field is JSON-escaped (\/ instead of /) — we unescape in b64ToBytes.
  const m = html.match(
    /window\.__PX\s*=\s*(\{"n":"([^"]+)","d":"([^"]+)","v":"[^"]*"\})/
  );
  if (!m) throw new Error("Could not parse __PX from putarin page");
  return { n: m[2], d: m[3] };
}

// ─── Step 5: Fetch AES-256 key from /api/pk ───────────────────────────
async function fetchPk(nonce: string, base: string): Promise<string> {
  const res = await fetch(`${base}/api/pk?n=${encodeURIComponent(nonce)}`, {
    headers: { ...HEADERS, Referer: `${base}/` },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`/api/pk HTTP ${res.status}`);
  const key = (await res.text()).trim();
  if (key.length < 64) throw new Error(`Key too short: ${key.length} chars`);
  return key;
}

// ─── Step 6: AES-256-GCM decrypt → PLAYER config JSON ────────────────
// Uses WebCrypto (Bun implements the Web Crypto API, so this is identical
// to what px.js does in the browser — no polyfill needed).
async function decryptPlayer(px: { n: string; d: string }, base: string): Promise<{
  file: string;
  type: string;
  image?: string;
  key?: string;
}> {
  const keyHex = await fetchPk(px.n, base);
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
  const ptBuffer = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    cryptoKey,
    ct
  );
  const text = new TextDecoder().decode(ptBuffer);
  return JSON.parse(text);
}

// ─── Full pipeline: title → playable HLS URL ──────────────────────────
async function resolveLk21(
  title: string,
  year?: string,
  kind: "movie" | "tv" = "movie"
): Promise<{
  sources: Array<{ quality: string; url: string; provider: string; type: string }>;
  subtitles: Array<{ language: string; url: string }>;
}> {
  // 1. Search lk21 by title.
  const results = await searchLk21(title);
  if (results.length === 0) {
    return { sources: [], subtitles: [] };
  }

  // 2. Pick the best match. Normalize both sides (lowercase, strip non-
  // alphanumeric) and prefer exact title match. Year is a tiebreaker —
  // lk21 slugs sometimes include the year (e.g., "insurgent-2015").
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
    // Year tiebreaker: if the slug ends with the year, boost it.
    if (year && slugNorm.endsWith(norm(year))) score += 10;
    if (score > bestScore) {
      bestScore = score;
      best = r;
    }
  }
  if (!best || bestScore < 60) {
    return { sources: [], subtitles: [] };
  }

  // 3. Fetch the movie detail page → extract putarin embed code.
  const putarin = await extractPutarinCode(best.url);
  if (!putarin) {
    return { sources: [], subtitles: [] };
  }

  // 4. Fetch the putarin embed page → extract __PX blob.
  const px = await extractPXBlob(putarin.code, putarin.base);

  // 5. Decrypt the PLAYER config → get the HLS file URL.
  const player = await decryptPlayer(px, putarin.base);

  // The file is a relative URL like "/api/hls?t={JWT}". Make absolute
  // using the putarin domain we detected.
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
        type: "hls-direct", // CORS-open, browser plays via hls.js
      },
    ],
    subtitles: [], // putarin doesn't embed subs in the m3u8
  };
}

// ─── HTTP server (Bun) ───────────────────────────────────────────────
async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }

  try {
    // Health check
    if (path === "/lk21/health") {
      return Response.json(
        { ok: true, version: "1.0.0", service: "lk21-resolver" },
        { headers: CORS }
      );
    }

    // Search endpoint (debugging + matching preview)
    if (path === "/lk21/search") {
      const q = url.searchParams.get("q") || "";
      if (!q) {
        return Response.json(
          { error: "q parameter required" },
          { status: 400, headers: CORS }
        );
      }
      const results = await searchLk21(q);
      return Response.json({ query: q, count: results.length, results }, { headers: CORS });
    }

    // Resolve endpoint — the main entry point.
    if (path === "/lk21/resolve") {
      const title = url.searchParams.get("title") || "";
      const year = url.searchParams.get("year") || undefined;
      const kind = (url.searchParams.get("kind") || "movie") as "movie" | "tv";

      if (!title) {
        return Response.json(
          { error: "title parameter required" },
          { status: 400, headers: CORS }
        );
      }

      const result = await resolveLk21(title, year, kind);
      return Response.json(
        { title, year, kind, ...result },
        { headers: CORS }
      );
    }

    return Response.json(
      { error: "Not found", endpoints: ["/lk21/health", "/lk21/search?q=", "/lk21/resolve?title=&year=&kind="] },
      { status: 404, headers: CORS }
    );
  } catch (e: any) {
    return Response.json(
      { error: e.message, stack: e.stack?.slice(0, 500) },
      { status: 500, headers: CORS }
    );
  }
}

const server = Bun.serve({ port: PORT, fetch: handle });
console.log(`[lk21-resolver] Listening on http://0.0.0.0:${PORT}`);
console.log(`[lk21-resolver] Endpoints:`);
console.log(`  GET /lk21/health`);
console.log(`  GET /lk21/search?q={query}`);
console.log(`  GET /lk21/resolve?title={title}&year={year}&kind=movie|tv`);
