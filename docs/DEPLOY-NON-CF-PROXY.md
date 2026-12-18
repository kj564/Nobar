# Alternatif Non-Cloudflare untuk nobar-proxy

> Status: siap deploy. Bundle-nya ada di `mini-services/nobar-proxy/`
> (lk21 resolver + **mzfi/hakunaymatata resolver (play v1+v2 crypto)** +
> MP4 proxy bcdn/bcdnxw + subtitle SRT→VTT + health, satu proses Bun).

> **UPDATE 2026-12-18 — HF Docker Space kini berbayar.** Hugging Face
> mengubah kebijakan: Docker Space sekarang butuh langganan PRO; yang
> gratis tinggal Static Space, dan Static tidak bisa menjalankan proxy
> Bun kita. Urutan opsi di bawah di-re-rank: **Render free → Koyeb free
> → HF Space (PRO, cadangan)**. Bundle-nya sama persis, tinggal ganti
> host — service membaca `PORT` dari env, jadi tanpa perubahan kode.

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

### 1. Render.com — GRATIS, opsi utama (pengganti HF)

- Free web service: 512MB RAM / 0.1 CPU, **tidur setelah 15 menit idle**,
  cold start 30–60 detik → keep-alive wajib dan **sudah siap**:
  workflow `keep-alive.yml` ping `/health` tiap 10 menit (cron GitHub
  Actions bisa telat beberapa menit, jadi idealnya plus UptimeRobot /
  cron-job.org tiap 5 menit — dua-duanya gratis).
- Egress **bukan IP CF** → lk21/bcdnxw tidak memblokir.
- **Blueprint siap pakai: `render.yaml` di root repo.** Langkah:
  1. Dashboard Render → New + → **Blueprint** → connect repo `kj564/Nobar`.
  2. Render membaca `render.yaml` (runtime Docker, context
     `mini-services/nobar-proxy`, health check `/health`) → Apply.
  3. Build ~1–2 menit → test `https://<app>.onrender.com/health`.
- Tanpa blueprint juga bisa: New Web Service → connect repo → Runtime:
  **Docker** → root dir `mini-services/nobar-proxy` → Create.
- 750 jam instance gratis/bulan — cukup untuk 1 service nyala 24/7.

### 2. Koyeb — GRATIS, scale-to-zero

- Cold start cepat (~beberapa detik) karena scale-to-zero.
- Deploy: Dashboard → Create App → GitHub `kj564/Nobar` → Builder:
  **Docker** → Dockerfile path `mini-services/nobar-proxy/Dockerfile` →
  instance **Free**. Koyeb meng-inject `PORT` (default 8000) — service
  kita sudah membacanya, tanpa perubahan kode.
- URL: `https://<app>-<org>.koyeb.app`; health check diarahkan ke `/health`.

### 3. Hugging Face Spaces — kini BERBAYAR (PRO), opsi cadangan

- Dulu peringkat #1: Docker Space CPU Basic gratis (2 vCPU / 16GB RAM).
  **Perubahan kebijakan Desember 2026: Docker Space wajib langganan
  PRO**; yang gratis tinggal Static Space yang tidak bisa menjalankan
  proxy. Akun `kamja564` sudah dibuat, tapi tanpa PRO tidak bisa membuat
  Docker Space — belum ada Space yang dibuat, jadi tidak ada yang perlu
  di-rollback.
- Kalau nanti langganan PRO: 3 file yang sama tetap dipakai tanpa
  perubahan kode — `README.md` (front-matter `sdk: docker`,
  `app_port: 7860`), `Dockerfile`, `index.ts` → New Space → SDK Docker
  → build otomatis ~1–2 menit → `https://<user>-nobar-proxy.hf.space/health`.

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

## Setelah dapat URL (mis. `https://nobar-proxy-xxxx.onrender.com`)

1. GitHub repo → Settings → Secrets and variables → Actions → New repository
   secret (dua-duanya):
   ```
   NEXT_PUBLIC_LK21_RESOLVER_URL = https://nobar-proxy-xxxx.onrender.com
   NEXT_PUBLIC_BCDNXW_PROXY_URL  = https://nobar-proxy-xxxx.onrender.com
   NEXT_PUBLIC_NOBAR_PROXY_URL   = https://nobar-proxy-xxxx.onrender.com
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

## Keep-alive (GitHub Actions, gratis)

Sudah terpasang sebagai `.github/workflows/keep-alive.yml` — ping `/health`
tiap 10 menit, skip otomatis selama secret belum di-set. Set secret:

```
NOBAR_PROXY_HEALTH_URL = https://<app>.onrender.com/health
```

Untuk Render free, pasang juga UptimeRobot (gratis, tiap 5 menit) sebagai
pinger utama — cron GitHub Actions bisa terlambat beberapa menit sehingga
jarak antar-ping kadang melewati batas idle 15 menit.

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
