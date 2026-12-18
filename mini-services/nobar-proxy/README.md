---
title: Nobar Proxy
emoji: 🎬
colorFrom: red
colorTo: gray
sdk: docker
app_port: 7860
pinned: false
---

# Nobar Proxy — non-Cloudflare backend

lk21 resolver + MP4 proxy (bcdn/bcdnxw) that runs on a **non-Cloudflare IP**.
Created because lk21 rate-limits CF IPs and bcdnxw blocks them outright.

## Endpoints

| Route | Purpose |
|---|---|
| `GET /health` | Health check (use for keep-alive pings) |
| `GET /lk21/resolve?title=&year=&kind=` | Full lk21 → putarin pipeline → CORS-open HLS URL (5h cache) |
| `GET /lk21/search?q=` | lk21 search (debug) |
| `GET /mp4?url={encoded}` | MP4 proxy: bcdn (no UA), bcdnxw (UA + Referer mzfi.me), Range support |

## Keep-alive (important)

Free HF Spaces sleep after ~48h of inactivity. Point a free monitor
(UptimeRobot, cron-job.org, GitHub Actions cron) at `/health` every 10–15 min
to keep the Space awake and cold starts out of the video path.
