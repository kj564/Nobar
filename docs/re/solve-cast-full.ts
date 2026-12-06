/**
 * videonode-de-cast: Full server-side flow to get HLS URL from mfw09.org (cast endpoint)
 *
 * Flow:
 * 1. POST /api/videos/access/challenge → get challenge_id + nonce
 * 2. Generate ECDSA P-256 key pair, sign nonce → POST /api/videos/access/attest → get JWT token
 * 3. POST /api/videos/<code>/embed/captcha with fingerprint → get PoW challenge
 * 4. Solve PoW (custom hash, difficulty 16)
 * 5. POST /api/videos/<code>/embed/captcha/verify → get captcha token
 * 6. POST /api/videos/<code>/embed/playback → get AES-256-GCM encrypted config
 * 7. Decrypt: key = concat(b64decode(key_parts[16]), b64decode(key_parts[13])) for version "17"
 * 8. AES-256-GCM decrypt → JSON with sources[].url = HLS URL
 */

// ── PoW Hash (from pow.js) ──
const be = 512, lt = be - 1, dr = 2, lr = 0x9E3779B1, hr = 0x85EBCA77;
const re = (t: number, e: number) => (t << e | t >>> (32 - e)) >>> 0;
const ht = (t: number, e: number) => Math.imul(t, e) >>> 0;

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

function gr(t: Uint8Array): Uint32Array {
  const e = new Uint32Array([1779033703, 3144134277, 1013904242, 2773480762]);
  for (let i = 0; i < t.length; i++) { e[0] = (e[0] + t[i]) >>> 0; e[0] = re(e[0], 7); ye(e); }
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

function wr(t: Uint32Array): number {
  let e = 0;
  for (let r = 0; r < t.length; r++) {
    const n = t[r];
    if (n === 0) { e += 32; continue; }
    return e + Math.clz32(n);
  }
  return e;
}

function solvePow(nonce: string, difficulty: number, timeoutMs = 30000): string | null {
  if (difficulty <= 0) return "0";
  const prefix = nonce + ":";
  const start = Date.now();
  let counter = 0;
  for (;;) {
    const d = gr(new TextEncoder().encode(prefix + counter));
    if (wr(d) >= difficulty) return String(counter);
    counter++;
    if ((counter & 1023) === 0 && Date.now() - start > timeoutMs) return null;
  }
}

// ── Base64URL helpers ──
function b64urlDecode(s: string): Uint8Array {
  const t = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = t.length % 4 === 0 ? 0 : 4 - (t.length % 4);
  const b64 = t + "=".repeat(pad);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

// ── AES-256-GCM key assembly (from videoPages.js Fa/ys/xs/La/Ca) ──
function assembleKey(playback: any): Uint8Array {
  const version = String(playback.version || "1");
  const keyParts: string[] = playback.key_parts || [];

  // Ca() generates: for n=1..20: e[String(n)] = [n, 31-n]
  const n = parseInt(version, 10);
  const indices = (n >= 1 && n <= 20) ? [n, 31 - n] : [];

  // ys(): select key_parts by 1-based indices
  let selected: string[];
  if (indices.length > 0) {
    selected = indices
      .map(o => Number(o))
      .filter(o => Number.isInteger(o) && o >= 1 && o <= keyParts.length)
      .map(o => keyParts[o - 1])
      .filter(o => typeof o === "string" && o.length > 0);
    if (selected.length === 0) selected = keyParts;
  } else {
    selected = keyParts;
  }

  // xs(): base64url decode each + concatenate
  const decoded = selected.filter(s => typeof s === "string" && s.length > 0).map(b64urlDecode);
  const totalLen = decoded.reduce((a, p) => a + p.length, 0);
  const key = new Uint8Array(totalLen);
  let off = 0;
  for (const p of decoded) { key.set(p, off); off += p.length; }
  return key;
}

async function decryptPlayback(playback: any): Promise<any> {
  const key = assembleKey(playback);
  console.log(`   Key assembled: ${key.length} bytes (AES-${key.length * 8}-GCM)`);

  const iv = b64urlDecode(playback.iv);
  const payload = b64urlDecode(playback.payload);
  console.log(`   IV: ${iv.length} bytes, Payload: ${payload.length} bytes`);

  const cryptoKey = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]);
  const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, cryptoKey, payload);
  const text = new TextDecoder().decode(decrypted);
  return JSON.parse(text);
}

// ── Main flow ──
const CODE = process.argv[2] || "uy8lz3lz20jq";
const BASE = "https://mfw09.org";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

async function main() {
  // Step 1: access/challenge
  console.log("1. Getting access challenge...");
  const chRes = await fetch(`${BASE}/api/videos/access/challenge`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({}),
  });
  const challenge = await chRes.json();
  console.log("   Challenge:", { challenge_id: challenge.challenge_id, nonce: challenge.nonce });

  // Step 2: Generate ECDSA P-256 key pair + sign nonce
  console.log("2. Generating ECDSA P-256 key pair + signing nonce...");
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );

  const nonceBytes = new TextEncoder().encode(challenge.nonce);
  const signatureBuf = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    keyPair.privateKey,
    nonceBytes
  );
  const signature = b64urlEncode(new Uint8Array(signatureBuf));

  const pubKey = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  console.log("   Public key:", { x: pubKey.x?.substring(0, 20) + "...", y: pubKey.y?.substring(0, 20) + "..." });

  // Step 3: access/attest
  console.log("3. Attesting...");
  const client = {
    user_agent: UA,
    architecture: "x86",
    bitness: "64",
    platform: "Win32",
    platform_version: "",
    model: "",
    ua_full_version: "120.0.0.0",
    brand_full_versions: [{ brand: "Chromium", version: "120.0.0.0" }],
    pixel_ratio: 1,
    screen_width: 1920,
    screen_height: 1080,
    color_depth: 24,
    languages: ["en-US", "en"],
    timezone: "Asia/Jakarta",
    hardware_concurrency: 8,
    device_memory: 8,
    touch_points: 0,
    webgl_vendor: "Google Inc. (Google)",
    webgl_renderer: "ANGLE (Google Vulkan)",
  };

  const attestRes = await fetch(`${BASE}/api/videos/access/attest`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({
      viewer_id: "",
      device_id: "",
      challenge_id: challenge.challenge_id,
      nonce: challenge.nonce,
      signature,
      public_key: pubKey,
      client,
    }),
  });
  const attest = await attestRes.json();
  console.log("   Attest:", { confidence: attest.confidence, viewer_id: attest.viewer_id, hasToken: !!attest.token });

  if (!attest.token) { console.error("   FAILED:", JSON.stringify(attest)); return; }

  const fingerprint = {
    token: attest.token,
    viewer_id: attest.viewer_id,
    device_id: attest.device_id,
    confidence: attest.confidence,
  };

  // Step 4: captcha challenge
  console.log("4. Getting PoW challenge...");
  const capRes = await fetch(`${BASE}/api/videos/${CODE}/embed/captcha`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Embed-Origin": "videonode.de",
      "X-Embed-Referer": "https://videonode.de/",
      "X-Embed-Parent": `https://mfw09.org/e/${CODE}`,
      "User-Agent": UA,
    },
    body: JSON.stringify({ fingerprint }),
  });
  const cap = await capRes.json();
  console.log("   PoW:", { nonce: cap.pow_nonce, difficulty: cap.pow_difficulty, algorithm: cap.algorithm });

  // Step 5: Solve PoW
  console.log(`5. Solving PoW (difficulty=${cap.pow_difficulty})...`);
  const t0 = Date.now();
  const solution = solvePow(cap.pow_nonce, cap.pow_difficulty);
  console.log(`   Solved in ${Date.now() - t0}ms: solution=${solution}`);

  // Step 6: Verify PoW
  console.log("6. Verifying PoW...");
  const verRes = await fetch(`${BASE}/api/videos/${CODE}/embed/captcha/verify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Embed-Origin": "videonode.de",
      "X-Embed-Referer": "https://videonode.de/",
      "X-Embed-Parent": `https://mfw09.org/e/${CODE}`,
      "User-Agent": UA,
    },
    body: JSON.stringify({ pow_token: cap.pow_token, solution, fingerprint }),
  });
  const ver = await verRes.json();
  console.log("   Verified:", { status: ver.status, hasToken: !!ver.token });

  if (!ver.token) { console.error("   FAILED:", JSON.stringify(ver)); return; }

  // Step 7: Get playback config
  console.log("7. Fetching playback config...");
  const pbRes = await fetch(`${BASE}/api/videos/${CODE}/embed/playback`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Captcha-Token": ver.token,
      "X-Embed-Origin": "videonode.de",
      "X-Embed-Referer": "https://videonode.de/",
      "X-Embed-Parent": `https://mfw09.org/e/${CODE}`,
      "User-Agent": UA,
    },
    body: JSON.stringify({ fingerprint }),
  });
  const pb = await pbRes.json();
  console.log("   Playback:", { algorithm: pb.playback?.algorithm, version: pb.playback?.version, keyParts: pb.playback?.key_parts?.length });

  // Step 8: Decrypt!
  console.log("8. Decrypting AES-256-GCM playback config...");
  const decrypted = await decryptPlayback(pb.playback);
  console.log("   DECRYPTED:");
  console.log(JSON.stringify(decrypted, null, 2).substring(0, 5000));

  // Extract HLS URL
  if (decrypted.sources && decrypted.sources.length > 0) {
    console.log("\n=== HLS STREAM URL ===");
    for (const s of decrypted.sources) {
      console.log(`  ${s.quality || s.label || "default"}: ${s.url}`);
    }
  }
}

main().catch(console.error);
