# videonode.de iframe3 Reverse Engineering Report

## Overview

All 3 videonode.de iframe endpoints (`p2p`, `cast`, `hydrax`) follow the same
initial pattern: the iframe page POSTs to `/api.php` with `host=<type>&id=<id>`,
receiving a JSON `{embedUrl}` that points to the actual player page.

```
videonode.de/iframe3/<host>/<id>
  → POST videonode.de/api.php  body: host=<host>&id=<id>
  → {embedUrl: "<downstream_player>"}
```

Each host resolves to a different downstream player with different streaming tech:

| Host | Downstream Player | Stream Tech | Ad-free? | CORS? |
|------|------------------|-------------|----------|-------|
| p2p  | playcdn.de       | HLS (MPEG-TS, .pict disguised) + WebRTC P2P | YES | YES (`*`) |
| cast | mfw09.org (Byse) | HLS (standard .ts) via JW Player 8 + PoW captcha | YES | YES (`*`) |
| hydrax | abyssplayer.com | Direct MP4 from Google Cloud Storage | YES* | Signed URL |

*hydrax has popup ads before the video plays, but the stream itself is ad-free.

---

## 1. p2p → playcdn.de (HLS + WebRTC P2P)

### Flow

```
1. POST videonode.de/api.php  →  {embedUrl: "https://playcdn.de/<slug>?cb=3"}
2. GET  playcdn.de/<slug>      →  HTML page with JW Player + hls.js + P2P Media Loader
3. GET  playcdn.de/verify/<slug>  →  {status, title, poster, fileUrl}
4. fileUrl = "https://stream.playcdn.de/playlist/<hash>/1/0.m3u8?x=1"
5. HLS playlist → segments on duck.*.xyz domains (18+ rotating CDNs)
```

### Key Details

- **Verify endpoint**: `GET https://playcdn.de/verify/<slug>`
  - Returns: `{status:"success", title, poster, fileUrl}`
  - No auth, no Referer check, fully public
  - Example: `GET /verify/MDkzZjBhZWYxY2U5MzFhOQCk92WLFY4`

- **HLS playlist**: `https://stream.playcdn.de/playlist/<hash>/1/0.m3u8?x=1`
  - Cloudflare cached (`cf-cache-status: HIT`)
  - `access-control-expose-headers: Content-Length,Content-Range`
  - `vary: Origin`
  - `content-type: application/vnd.apple.mpegurl`

- **Segments**: `https://duck.<random_domain>.xyz/docs/<hash>/NNN.pict`
  - 18+ rotating CDN domains: qornexia, blaytoro, zenvokar, xyravolt, myntraza, quolnity, dravexio, vynclaro, troxenly, kelvario, pyntravo, zorlaxin, nexavora, brynthex, jolvexar, kraylith, plontrix, xenvaris...
  - `.pict` extension = disguised MPEG-TS (Content-Type: `image/x-pict`)
  - Actual format: 188-byte MPEG-TS packets (0x47 sync byte at every 188-byte boundary)
  - Encoded with FFmpeg (visible in TS header: "FFmpeg Service01")
  - Cloudflare cached, `accept-ranges: bytes`, `cache-control: public, max-age=31536000, immutable`

- **P2P layer** (optional, for segment sharing between peers):
  - Library: `p2p-media-loader-hlsjs.min.js` (Novage P2P Media Loader)
  - WebRTC trackers: `wss://tracker.playcdn.de`, `wss://tracker.openwebtorrent.com`
  - Config: `forwardSegmentCount:60, simultaneousP2PDownloads:5, cachedSegmentsCount:200`
  - P2P is optional — HTTP fallback always works

- **Player**: JW Player 8 (`jwplayer.js`) with `p2p-jwplayer.hlsjs.min.js` provider
  - hls.js config: `maxBufferLength:60, capLevelToPlayerSize:true, backBufferLength:30`

### CORS Test Results

```bash
# Playlist — CORS-open
curl -sI -H "Origin: https://example.com" \
  "https://stream.playcdn.de/playlist/169cc2e1d9dbba749e07e8c2aba0db67/1/0.m3u8?x=1"
# → access-control-expose-headers: Content-Length,Content-Range
# → vary: Origin

# Segments — Cloudflare cached, no auth needed
curl -sI "https://duck.qornexia.xyz/docs/169cc2e1d9dbba749e07e8c2aba0db67/000.pict"
# → content-type: image/x-pict (disguised)
# → cf-cache-status: HIT
# → accept-ranges: bytes
# → First byte = 0x47 (MPEG-TS sync)
```

### Implementation (ad-free, direct HLS)

```typescript
// 1. Resolve videonode → playcdn
const apiRes = await fetch('https://videonode.de/api.php', {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: `host=p2p&id=${VIDEO_ID}`,
});
const { embedUrl } = await apiRes.json();
// embedUrl = "https://playcdn.de/MDkzZjBhZWYxY2U5MzFhOQCk92WLFY4?cb=3"

// 2. Extract slug from embedUrl
const slug = embedUrl.split('/').pop()?.split('?')[0];

// 3. Get HLS URL from verify endpoint
const verifyRes = await fetch(`https://playcdn.de/verify/${slug}`);
const { fileUrl } = await verifyRes.json();
// fileUrl = "https://stream.playcdn.de/playlist/169cc2e1d9dbba749e07e8c2aba0db67/1/0.m3u8?x=1"

// 4. Play with hls.js (CORS-open, no proxy needed)
const hls = new Hls();
hls.loadSource(fileUrl);
hls.attachMedia(videoElement);
```

**No proxy needed. No PoW. No captcha. No ads. Pure HLS.**

---

## 2. cast → mfw09.org (Byse Frontend, HLS + PoW captcha)

### Flow

```
1. POST videonode.de/api.php  →  {embedUrl: "https://mfw09.org/e/<code>"}
2. SPA loads (Vite/React), reads document.referrer for embed context
3. GET  mfw09.org/api/videos/<code>/embed/details   → {title, poster, ...}
4. GET  mfw09.org/api/videos/<code>/embed/settings   → player settings
5. User clicks "Play video" button (anti-bot)
6. POST mfw09.org/api/videos/access/challenge        → access challenge
7. POST mfw09.org/api/videos/access/attest           → access attestation
8. POST mfw09.org/api/videos/<code>/embed/captcha     → PoW challenge
9. Solve PoW (custom hash, difficulty=16, ~3s)
10. POST mfw09.org/api/videos/<code>/embed/captcha/verify  → verified token
11. POST mfw09.org/api/videos/<code>/embed/playback  → encrypted playback config
12. Decrypt playback config → sources[].url = HLS master playlist
13. JW Player 8 plays HLS via hls.js (MSE, blob: URL)
```

### Key Details

- **Embed context headers** (required for all API calls):
  - `Referer: https://videonode.de/` (domain-locked)
  - `Origin: https://videonode.de`
  - `X-Embed-Origin: https://videonode.de` (set by SPA from document.referrer)
  - `X-Embed-Referer: <parent_referrer>` (optional)
  - `X-Embed-Parent: <parent_frame_url>` (optional)
  - `credentials: include` (cookies)

- **PoW Challenge** (`POST /api/videos/<code>/embed/captcha`):
  ```json
  {
    "pow_nonce": "e01deaefc8299a3b4b239be361ca32da",
    "pow_difficulty": 16,
    "pow_token": "m8Hm3796pUB_s85WlsOry5Fdd9IAldXm...",
    "expires_in": 1800,
    "algorithm": "sha256-leading-zero-bits"
  }
  ```
  **NOTE**: The API says "sha256" but the actual hash is a CUSTOM SipHash-like
  construction (NOT standard SHA256). This is intentional obfuscation.

- **PoW Solver** (extracted from `pow-BVoJR6z4.js`, function `Er`):
  ```
  prefix = pow_nonce + ":"
  for counter = 0, 1, 2, ...:
      hash = custom_hash(prefix + str(counter))
      if leading_zero_bits(hash) >= pow_difficulty:
          return str(counter)
  ```
  - Custom hash: SipHash-like mixing with SHA256 init values (H0-H3)
  - State: Uint32Array(4) initialized with [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a]
  - Output: Uint32Array(8) = 256-bit hash
  - Difficulty 16 = ~65536 attempts average, solves in ~1-3 seconds
  - Timeout: 20 seconds

- **PoW Verify** (`POST /api/videos/<code>/embed/captcha/verify`):
  ```json
  // Request:
  { "pow_token": "<from challenge>", "solution": "<counter>" }
  // Response:
  { "status": "ok", "token": "<verified_token>", "expires_in": 1800 }
  ```

- **Playback config** (`POST /api/videos/<code>/embed/playback`):
  - Headers: `X-Captcha-Token: <verified_token>`, `X-Embed-Origin: https://videonode.de`
  - Body: `{fingerprint: <device_fingerprint>}` (encrypted with AES-GCM)
  - Response: encrypted playback config with `sources[].url`
  - The fingerprint involves ECDSA P-256 key generation + AES-GCM encryption

- **HLS Stream** (from playback config):
  ```
  https://edge1-vienna-sprintcdn.owphbf24.com/hls2/04/12176/<code>_x/master.m3u8
    ?t=<token>&s=<timestamp>&e=10800&f=<file_id>&srv=<server>&asn=<asn>&sp=<speed>&p=0
  ```
  - `e=10800` = 3-hour expiry
  - `access-control-allow-origin: *` (fully CORS-open!)
  - Standard .ts segments (no disguise)
  - 1920x800, 25fps, H.264 + AAC

### PoW Hash Implementation (verified working)

```typescript
// Constants
const be = 512;          // state words
const lt = be - 1;       // 511 — wrap mask
const dr = 2;            // expansion rounds
const lr = 2654435761;   // 0x9E3779B1 (golden ratio)
const hr = 2246822519;   // 0x85EBCA77

// rotate left 32-bit
const re = (t: number, e: number) => (t << e | t >>> (32 - e)) >>> 0;
// 32-bit multiply
const ht = (t: number, e: number) => Math.imul(t, e) >>> 0;

// SipHash-like state mixing on Uint32Array(4)
function ye(t: Uint32Array) {
  t[0] = (t[0] + t[1]) >>> 0;
  t[3] = re(t[3] ^ t[0], 16);
  t[2] = (t[2] + t[3]) >>> 0;
  t[1] = re(t[1] ^ t[2], 12);
  t[0] = (t[0] + t[1]) >>> 0;
  t[3] = re(t[3] ^ t[0], 8);
  t[2] = (t[2] + t[3]) >>> 0;
  t[1] = re(t[1] ^ t[2], 7);
}

// Custom hash: Uint8Array → Uint32Array(8) [256-bit output]
function gr(t: Uint8Array): Uint32Array {
  const e = new Uint32Array([1779033703, 3144134277, 1013904242, 2773480762]);
  for (let i = 0; i < t.length; i++) {
    e[0] = (e[0] + t[i]) >>> 0;
    e[0] = re(e[0], 7);
    ye(e);
  }
  for (let i = 0; i < 8; i++) ye(e);
  const r = new Uint32Array(be);
  for (let i = 0; i < be; i++) { ye(e); r[i] = (e[0] ^ e[2]) >>> 0; }
  for (let i = 0; i < dr; i++) {
    for (let s = 0; s < be; s++) {
      const a = r[s] & lt;
      let c = (r[s] + r[a]) >>> 0;
      c = re(c, 13);
      c = (c ^ ht(r[(s + 1) & lt], lr)) >>> 0;
      r[s] = c;
      e[0] = (e[0] ^ c) >>> 0;
      ye(e);
    }
  }
  const n = new Uint32Array(8);
  const o = be / 8;
  for (let i = 0; i < 8; i++) {
    ye(e);
    let s = e[0];
    const a = i * o;
    for (let c = 0; c < o; c++) {
      const d = r[a + c];
      s = (s + d) >>> 0;
      s = re(s, 5);
      s = (s ^ ht(d, hr)) >>> 0;
    }
    n[i] = (s ^ e[2]) >>> 0;
  }
  return n;
}

// Count leading zero bits across Uint32Array
function wr(t: Uint32Array): number {
  let e = 0;
  for (let r = 0; r < t.length; r++) {
    const n = t[r];
    if (n === 0) { e += 32; continue; }
    return e + Math.clz32(n);
  }
  return e;
}

// Solve PoW
function solvePow(nonce: string, difficulty: number): string {
  const prefix = nonce + ":";
  let counter = 0;
  for (;;) {
    const d = gr(new TextEncoder().encode(prefix + counter));
    if (wr(d) >= difficulty) return String(counter);
    counter++;
  }
}
```

### Implementation Notes

The cast endpoint has the most complex protection:
1. **Domain lock** — requires `Referer: https://videonode.de/` (must proxy through Worker)
2. **PoW captcha** — solvable in ~1-3 seconds (custom hash, difficulty 16)
3. **Encrypted playback body** — requires device fingerprint (ECDSA + AES-GCM)
4. **Access challenge/attest** — additional anti-bot layer before captcha

**Practical approach**: Use a Cloudflare Worker to:
1. Proxy API calls with `Referer: https://videonode.de/`
2. Solve the PoW server-side
3. For the encrypted playback body: either reverse the fingerprint+AES-GCM
   flow, OR use a headless browser to run the SPA and capture the final HLS URL

**The final HLS URL is fully CORS-open** (`access-control-allow-origin: *`)
and can be played directly with hls.js once obtained.

---

## 3. hydrax → abyssplayer.com (Direct MP4 from GCS)

### Flow

```
1. POST videonode.de/api.php  →  {embedUrl: "https://abyssplayer.com/<slug>"}
2. GET  abyssplayer.com/<slug>  →  HTML with JW Player + base64-encoded data
3. base64 data = JSON {slug, md5_id, user_id, media, config}
4. window.SoTrym(JSON.parse(atob(datas)))  →  decrypts media field
5. SoTrym() from core.bundle.js decrypts media → GCS URL
6. JW Player plays direct MP4 from Google Cloud Storage
```

### Key Details

- **Base64 data structure** (decoded from HTML):
  ```json
  {
    "slug": "d99zgqG1U",
    "md5_id": 31878774,
    "user_id": 216492,
    "media": "<encrypted binary blob>",
    "config": { "poster": false, "preview": false, "isDownload": false }
  }
  ```

- **`media` field**: Encrypted binary data containing the actual stream URL.
  Uses surrogate escapes (`\udcXX`) to encode binary bytes in a JSON string.
  Decrypted by `SoTrym()` function from `iamcdn.net/player-v2/core.bundle.js`.

- **`SoTrym` function**: Heavily obfuscated (control-flow flattening, hex string
  array, `_0xXXXX` variable names). Calls `_0x174049(data)` which performs the
  actual decryption. Full reversal requires deobfuscating the entire bundle.

- **Final stream URL** (from browser network capture):
  ```
  https://storage.googleapis.com/mediastorage/<timestamp>/<random>/<file_id>.mp4
  ```
  Examples:
  - `https://storage.googleapis.com/mediastorage/1796529767144/z22bg6u97ua/872265049.mp4`
  - `https://storage.googleapis.com/mediastorage/1796529771527/xtnzejg2pql/81347747.mp4`
  - `https://storage.googleapis.com/mediastorage/1796529809884/tkh02hk70bl/81347747.mp4`

- **URL pattern**:
  - `<timestamp>` = Unix milliseconds (changes each request, time-limited)
  - `<random>` = 10-char alphanumeric (changes each request)
  - `<file_id>` = numeric file ID (constant for same video)

- **GCS access**: The URL appears to be a signed/temporary URL that expires.
  Direct curl returns 403 (XML error) without proper context. The browser
  successfully loads it (206 partial content) because `SoTrym` generates
  a valid signed URL.

- **Player**: JW Player from `iamcdn.net/player/jwplayer.min.js`
  - Uses MSE (blob: URL) for playback
  - Danmu (bullet comments) plugin from `iamcdn.net/player-v2/danmu/`

- **Ad layer**: Popup ads from `decafeligiblyhad.com` before video plays.
  The `AYBBNu` function opens popup ads on click. After 2 popup attempts
  (or if adblock detected), the player is blocked.

### Implementation Notes

The hydrax endpoint is the hardest to proxy because:
1. `SoTrym` is heavily obfuscated — full reversal is a significant effort
2. The GCS URL is time-limited and signed
3. Popup ads are required before the video plays

**Practical approach**:
1. **Headless browser**: Run the SPA in a headless browser, intercept the
   GCS MP4 URL from network requests, then play it directly
2. **Deobfuscate SoTrym**: Reverse the `core.bundle.js` to understand the
   decryption algorithm (significant effort due to control-flow flattening)
3. **Embed the iframe**: Just embed `abyssplayer.com/<slug>` in an iframe
   (has ads but works)

---

## Summary: Ad-Free Stream Extraction

| Host | Method | Difficulty | Ad-Free Stream URL Pattern |
|------|--------|------------|---------------------------|
| **p2p** | `GET playcdn.de/verify/<slug>` → `fileUrl` | **EASY** (no auth) | `https://stream.playcdn.de/playlist/<hash>/1/0.m3u8?x=1` |
| **cast** | PoW solve + encrypted playback | **MEDIUM** (PoW + crypto) | `https://edge1-vienna-sprintcdn.owphbf24.com/hls2/.../master.m3u8?t=...` |
| **hydrax** | Deobfuscate SoTrym or headless browser | **HARD** (obfuscated) | `https://storage.googleapis.com/mediastorage/<ts>/<rand>/<id>.mp4` |

### Recommended Priority for Nobar

1. **p2p (playcdn.de)** — EASIEST. No auth, no PoW, fully CORS-open HLS.
   Just `GET /verify/<slug>` → get `fileUrl` → play with hls.js. Done.

2. **cast (mfw09.org)** — MEDIUM. PoW is solvable (~1-3s). The encrypted
   playback body is the main challenge. Use a Cloudflare Worker to proxy
   with correct Referer + solve PoW. For the encrypted body, either reverse
   the AES-GCM fingerprint flow or use a headless browser to capture the
   final HLS URL (which is then CORS-open).

3. **hydrax (abyssplayer.com)** — HARDEST. SoTrym is heavily obfuscated.
   Best approach: headless browser to capture the GCS MP4 URL, or just
   embed the iframe (accepts ads).

### All 3 streams are ultimately CORS-open

Once you obtain the final stream URL (through whatever means), all 3 can be
played directly in the browser with hls.js (p2p, cast) or a `<video>` element
(hydrax MP4) — no proxy needed for the actual media segments.
