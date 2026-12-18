# Alternatif Non-Cloudflare untuk nobar-proxy

> Status: siap deploy. Bundle-nya ada di `mini-services/nobar-proxy/`
> (lk21 resolver + **mzfi/hakunaymatata resolver (play v1+v2 crypto)** +
> MP4 proxy bcdn/bcdnxw + subtitle SRT→VTT + health, satu proses Bun).

## Kenapa butuh host non-CF?

CF Worker (`nobar-cdn-proxy`) bagus untuk static hosting, tapi **egress IP-nya
adalah IP Cloudflare yang publik** — dan itu yang jadi masalah:

| Target | Masalah dengan IP CF | Solusi |
|---|---|---|
| lk21 | rate-limit 403 setelah ~4 request cepat | resolver di IP lain + cache 5h |
| bcdnxw | block total (427) | proxy di IP lain + Referer mzfi.me |
| mzfi | deteksi CF→CF (429) | resolve dari browser user (sudah jalan) |
| bcdn | blokir header CF Worker | `/mp4-socket` di Worker (sudah jalan) |

## mzfi / hakunaymatata (UTAMA — RE lengkap 2026-12-06)

`hakunaymatata.com` = keluarga CDN bersama vidlink + mzfi (MovieBox):
`bcdn.` (vidlink MP4), `bcdnxw.` (mzfi MP4), `cacdn.` (captions SRT),
`sbcdnw.` (mzfi DASH). nobar-proxy v2.0.0 sekarang menjalankan pipeline
mzfi **penuh** di server:

1. Token: `GET /wefeed-h5api-bff/home` → header `x-user`.
2. Search: `POST /subject/search` (TV terindeks per musim: "Breaking Bad S5"
   + entri gabungan "S1-S7").
3. Play: `GET /subject/play` (v1) → kalau kosong, `GET /subject/play/v2`
   dengan **crypto session** (ECDH P-256 → HKDF → HMAC-SHA256 signature
   header `X-Play-*` + respons AES-256-GCM) — RE dari bundle SPA
   `playerDataService.8510aa4b.js`. Server bisa mengirim `Origin` +
   `Referer: mzfi.me` sekaligus (browser TIDAK bisa — Origin tak bisa
   dipalsukan → SITE_MISMATCH), jadi play/v2 **wajib server-side**.
4. **Unlock VIP: header `X-Vip-Restrict: 0`** (mode promo ?vip=1 SPA).
   Tanpa ini stream MP4 balik `vipLocked:true` + `url:""`.
5. Captions: `GET /subject/caption?format=MP4&id={streamId}` → SRT di
   `cacdn.hakunaymatata.com` → dikonversi VTT via `/subtitle`.

Endpoint baru:
```bash
curl "https://<proxy-url>/mzfi/resolve?title=Inception&year=2010&kind=movie"
curl "https://<proxy-url>/mzfi/resolve?title=Breaking%20Bad&kind=tv&season=5&episode=1"
curl "https://<proxy-url>/mzfi/health"   # token + crypto session
```
Respons: `{sources:[{quality,url(bcdnxw),type:"mp4"}], subtitles:[{language,url("/subtitle?...")}], via:"v1|v2"}`.
Cache in-memory 5h (sukses) / 10 menit (gagal). Verifikasi 2026-12-06:
Inception 1080p MP4 + 16 subtitle (id/en) dan Breaking Bad S5E1 360/480p
+ 14 subtitle, semuanya `206` via `/mp4`.

## Opsi hosting, diranking

Catatan lanskap Desember 2026: **vidlink kini mengembalikan MP4 di
`fzmovies.cms` yang domainnya sudah MATI** (DNS NXDOMAIN) dan tidak ada HLS
lagi. Chain efektif sekarang: `mzfi (browser) → lk21 (Worker)`. Karena itu
penggantian peran lk21-resolver oleh host non-CF = dampaknya besar.

## Opsi hosting, diranking

### 1. Hugging Face Spaces (REKOMENDASI — gratis, tanpa kartu)

- Docker Space, CPU Basic gratis: 2 vCPU / 16GB RAM.
- URL publik HTTPS: `https://<user>-<space>.hf.space` — egress **bukan IP CF**.
- Tidur setelah ~48 jam tanpa trafik → pasang keep-alive ping `/health`
  tiap 10–15 menit (UptimeRobot / cron-job.org, gratis).
- CORS kita kontrol sendiri (sudah `ACAO:*`).

**Langkah deploy (tanpa git, ~5 menit):**
1. Login huggingface.co → New Space → nama `nobar-proxy`, SDK: **Docker**.
2. Upload 3 file dari `mini-services/nobar-proxy/`: `README.md` (sudah berisi
   front-matter `sdk: docker`, `app_port: 7860`), `Dockerfile`, `index.ts`.
3. Space build otomatis (~1–2 menit) → test `https://<user>-nobar-proxy.hf.space/health`.
4. Masukkan URL ke GitHub Secrets (lihat bawah).

**Langkah deploy (via git):**
```bash
git clone https://huggingface.co/spaces/<user>/nobar-proxy
cp mini-services/nobar-proxy/{index.ts,Dockerfile,README.md} nobar-proxy/
cd nobar-proxy && git add . && git commit -m "deploy" && git push
```

### 2. Render.com — gratis, sleep 15 menit

- 512MB, tidur setelah 15 menit idle, cold start 30–60 detik (wajib keep-alive).
- Deploy: New Web Service → connect repo → Runtime: Docker → root dir
  `mini-services/nobar-proxy` → URL `https://<app>.onrender.com`.

### 3. Koyeb — gratis, scale-to-zero

- Cold start cepat (~beberapa detik). Deploy via GitHub connect.

### 4. Oracle Cloud "Always Free" — terbaik jangka panjang

- VPS beneran (4 ARM OCPU / 24GB RAM), **selamanya gratis**, tidak tidur.
- Butuh kartu kredit untuk verifikasi + stok ARM kadang habis per region.
- Jalankan: `bun mini-services/nobar-proxy/index.ts` + systemd + Caddy/nginx TLS.

### 5. Perangkat di rumah + tunnel — gratis total

- Jalanin `bun mini-services/nobar-proxy/index.ts` di PC/mini-PC yang nyala
  24/7, expose via Cloudflare Tunnel **atau** Tailscale Funnel.
- Egress request keluar dari **IP rumah** → pasti tidak diblokir bcdnxw,
  tidak di-rate-limit lk21.
- Kekurangan: tergantung perangkat nyala.

### 6. fly.io — murah tapi bukan gratis

- Tidak ada free tier lagi; shared VM kecil ~$2–3/bulan, perlu kartu.

### TIDAK direkomendasikan

- **Deno Deploy** — akun sebelumnya di-suspend.
- **Vercel Edge Functions** — Edge Runtime berjalan di infra Cloudflare,
  egress-nya IP CF juga → percuma untuk masalah ini. (Node/AWS functions bisa,
  tapi limit durasi 10–60 detik bikin streaming MP4 rapuh.)
- **Railway** — trial credit sekali, habis → bayar.

## Setelah dapat URL (mis. `https://<user>-nobar-proxy.hf.space`)

1. GitHub repo → Settings → Secrets and variables → Actions → New repository
   secret (dua-duanya):
   ```
   NEXT_PUBLIC_LK21_RESOLVER_URL = https://<user>-nobar-proxy.hf.space
   NEXT_PUBLIC_BCDNXW_PROXY_URL  = https://<user>-nobar-proxy.hf.space
   NEXT_PUBLIC_NOBAR_PROXY_URL   = https://<user>-nobar-proxy.hf.space
   ```
   (`NEXT_PUBLIC_NOBAR_PROXY_URL` adalah env kanonik untuk seluruh bundle —
   mzfi + lk21 + /mp4 + /subtitle. Dua env lama tetap diterima.)
2. Push ke `main` (atau jalankan workflow "Deploy to Cloudflare Pages" manual)
   → build membakar kedua URL ke static export.
3. Chain resolve jadi:
   ```
   mzfi (browser, SW Referer) → lk21 via nobar-proxy (non-CF) → Worker lk21
   (fallback) → vidlink MP4 (via Worker /mp4-socket; bcdnxw → nobar-proxy /mp4)
   ```

## Keep-alive contoh (GitHub Actions, gratis)

```yaml
# .github/workflows/keep-alive.yml
name: Keep nobar-proxy awake
on:
  schedule: [{ cron: "*/15 * * * *" }]
  workflow_dispatch:
jobs:
  ping:
    runs-on: ubuntu-latest
    steps:
      - run: curl -fsS "${{ secrets.NOBAR_PROXY_HEALTH_URL }}" || true
```

## Testing checklist setelah deploy

```bash
curl https://<proxy-url>/health
curl "https://<proxy-url>/mzfi/health"
curl "https://<proxy-url>/mzfi/resolve?title=Inception&year=2010&kind=movie"
# → { sources: [{ url: "https://bcdnxw.hakunaymatata.com/...", type: "mp4" }], via: "v1" }
curl "https://<proxy-url>/lk21/resolve?title=Inception&year=2010"
# → { sources: [{ url: "https://putarin.../api/hls?t=...", type: "hls-direct" }] }
```
Lalu di app: buka film yang sebelumnya gagal (Top Gun: Maverick dulu butuh
fallback ini) → console `[NOBAR] mzfi (hakunaymatata) resolved via non-CF
proxy` / `[NOBAR] lk21 resolved via non-CF resolver`.

Dev lokal (sandbox): tanpa env — client otomatis memakai gateway
`?XTransformPort=3005` ke `bun mini-services/nobar-proxy/index.ts`.
