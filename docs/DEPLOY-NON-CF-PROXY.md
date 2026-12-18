# Hosting resolver Nobar — keputusan final (18 Dec 2026)

> **Status: PRODUKSI = Vercel.** Resolver live di **Vercel Function** (project
> `nobar-stream`, region `sin1`): `https://nobar-stream.vercel.app/api/nobar`.
> Dikerjakan lewat PR #4 (Vercel Function) → #5 (pindah ke
> `src/pages/api/nobar/[...slug].ts`, karena Next.js App Router mengabaikan
> root `api/`) → #6 (default `NEXT_PUBLIC_NOBAR_PROXY_URL` di
> `src/lib/cdn-proxy.ts` menunjuk ke sana, env masih bisa override).

## Kenapa Vercel?

Masalah lama tetap sama: CF Worker punya **egress IP Cloudflare** yang
diblokir target (lk21 rate-limit 403, bcdnxw 427 total, enacdn blokir IP CF).
Vercel Function jalan di infra AWS — **egress = IP AWS, bukan CF**.
Terbukti (diuji 18 Dec 2026):

| Uji | Hasil |
|---|---|
| `mzfi/resolve` Inception | `200` + 1080p + 16 subtitle |
| `lk21/resolve` | `200` |
| `/subtitle` | output WEBVTT valid |

## Batas: `/mp4` TIDAK AKTIF di Vercel (410) — JANGAN dihidupkan lagi

Project ini pernah **di-pause Vercel** karena Fast Origin Transfer (video
bytes lewat Function membakar kuota fair-use). Karena itu:

- `/mp4` di resolver Vercel sengaja dijawab `410`.
- Playback = **raw dari browser** + Service Worker inject `Referer: mzfi.me`.
- Jangan pernah route video bytes lewat Vercel, di jalur mana pun.

Pengaman kuota yang terpasang (jangan dihapus):

- `Cache-Control: s-maxage=3600` untuk resolve/search, `86400` untuk subtitle.
- Rate limit 60 req/menit/IP per instance.
- Kill switch env `NOBAR_RESOLVER_DISABLED=1` → semua endpoint `503`.

## Topologi produksi

| Komponen | Host | Catatan |
|---|---|---|
| Frontend (static export) | Cloudflare Pages — project **`nobar-6lc`** | `nobar-6lc.pages.dev`, deploy via `deploy-cloudflare.yml` (`--project-name=nobar-6lc`; **bukan** `nobar` — itu situs pihak lain) |
| Resolver (mzfi + lk21 + subtitle) | Vercel Function `nobar-stream` | `https://nobar-stream.vercel.app/api/nobar`, handler: `src/lib/nobar-handler.ts` |
| cdn-proxy (Worker) | CF Worker | vidlink / mp4-socket / subtitle fallback |

> Catatan deploy 18 Dec 2026: run pertama dengan `--project-name=nobar-6lc`
> berhasil melewati semua step build, tetapi **secret `CLOUDFLARE_API_TOKEN`
> ditolak Cloudflare (Authentication error, code 10000)** → perlu token baru
> (permission Cloudflare Pages: Edit) dipasang di repo secret
> `CLOUDFLARE_API_TOKEN`, lalu jalankan ulang workflow (ada
> `workflow_dispatch`, tanpa perubahan kode).

## Jalur yang DIBATALKAN (18 Dec 2026)

| Opsi | Alasan batal |
|---|---|
| Render.com free | kini **wajib kartu kredit** |
| Koyeb free | **hold $29** |
| Hugging Face Docker Space | wajib **PRO** (berbayar) |

Artefak jalur ini dipensiunkan dari repo: `render.yaml` (Render Blueprint) dan
`.github/workflows/keep-alive.yml` (ping keep-warm) **dihapus** — Vercel
serverless tidak tidur, tidak ada lagi host free yang perlu dijaga tetap
bangun. Bundle `mini-services/nobar-proxy/` tetap dipertahankan sebagai
referensi + dev lokal (gateway `?XTransformPort=3005`), bukan lagi jalur
produksi.

Opsi jangka panjang bila suatu saat butuh proxy video non-CF: VPS (Oracle
Always Free) atau perangkat rumah + Cloudflare Tunnel/Tailscale Funnel —
egress IP sendiri, bukan CF, dan bebas batas durasi Function.

## Pipeline mzfi yang di-RE (ringkas — kode lengkap di `src/lib/nobar-handler.ts`)

`hakunaymatata.com` = keluarga CDN vidlink + mzfi (MovieBox): `bcdn.` (vidlink
MP4), `bcdnxw.` (mzfi MP4), `cacdn.` (captions SRT), `sbcdnw.` (mzfi DASH).

1. Token: `GET /wefeed-h5api-bff/home` → header `x-user`.
2. Search: `POST /subject/search` (TV terindeks per musim + entri gabungan
   "S1-S7").
3. Play: `GET /subject/play` (v1) → kosong? `GET /subject/play/v2` dengan
   **crypto session** (ECDH P-256 → HKDF → HMAC-SHA256 header `X-Play-*`,
   respons AES-256-GCM). Server bisa kirim `Origin` + `Referer: mzfi.me`
   sekaligus (browser TIDAK bisa → SITE_MISMATCH) → play/v2 wajib
   server-side.
4. Unlock VIP: header `X-Vip-Restrict: 0` (mode promo `?vip=1` SPA).
5. Captions: `GET /subject/caption?format=MP4&id={streamId}` → SRT di
   `cacdn.hakunaymatata.com` → dikonversi VTT via `/subtitle`.

Cache in-memory 5 jam (sukses) / 10 menit (gagal).

## Testing checklist (resolver Vercel)

```bash
curl -L https://nobar-stream.vercel.app/api/nobar/health
curl -L "https://nobar-stream.vercel.app/api/nobar/mzfi/resolve?title=Inception&year=2010&kind=movie"
curl -L "https://nobar-stream.vercel.app/api/nobar/lk21/resolve?title=Inception&year=2010"
```

(`308` pertama adalah redirect trailing slash dari `trailingSlash: true`
Next.js — bukan error; fetch/curl `-L` mengikutinya otomatis.)

Lalu di app: buka film → console `[NOBAR] mzfi (hakunaymatata) resolved via
non-CF proxy: via=...`.

Dev lokal (sandbox): tanpa env — client otomatis memakai gateway
`?XTransformPort=3005` ke `bun mini-services/nobar-proxy/index.ts`.
