import type { NextConfig } from "next";

// BUILD_STATIC=true → static export for GitHub Pages (no dev server, no rewrites).
// Otherwise → local dev server with rewrites that proxy cdn-proxy paths to :3003.
const isBuild = process.env.BUILD_STATIC === "true";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  ...(isBuild ? { output: "export" as const } : {}),
  images: {
    unoptimized: true,
  },
  trailingSlash: true,
  basePath: process.env.NEXT_PUBLIC_BASE_PATH || "",
  // Allow local loopback origins AND the preview-chat iframe domain (the user
  // sees the app inside an iframe on preview-chat-*.space-z.ai). Without this,
  // Next.js blocks HMR WebSocket + font requests from these hosts as
  // "cross-origin attacks" which silently breaks React hydration in the iframe.
  allowedDevOrigins: [
    "127.0.0.1",
    "localhost",
    "21.0.14.236",
    "preview-chat-7eef2907-a34a-4bec-9eeb-16178ed7c77f.space-z.ai",
  ],
  typescript: {
    ignoreBuildErrors: true,
  },
  // Dev-only rewrites: forward cdn-proxy paths to the Bun mini-service on :3003.
  // In static-export mode these are ignored (the browser calls CDN_PROXY_URL instead,
  // set via NEXT_PUBLIC_CDN_PROXY_URL — points to the Cloudflare Worker in prod).
  // lk21-resolver is merged INTO cdn-proxy (same process, same port) so /lk21/*
  // routes there too.
  ...(!isBuild
    ? {
        async rewrites() {
          return [
            { source: "/vidlink/:path*", destination: "http://localhost:3003/vidlink/:path*" },
            { source: "/idlix/:path*", destination: "http://localhost:3003/idlix/:path*" },
            { source: "/mzfi/:path*", destination: "http://localhost:3003/mzfi/:path*" },
            { source: "/2embed/:path*", destination: "http://localhost:3003/2embed/:path*" },
            { source: "/mp4", destination: "http://localhost:3003/mp4" },
            { source: "/mzfi-play", destination: "http://localhost:3003/mzfi-play" },
            // vidlink Edge-Cache-Cookie HLS proxy (manifest + segment streaming)
            { source: "/hls/manifest", destination: "http://localhost:3003/hls/manifest" },
            { source: "/hls/segment", destination: "http://localhost:3003/hls/segment" },
            { source: "/lk21/:path*", destination: "http://localhost:3003/lk21/:path*" },
            { source: "/videonode/:path*", destination: "http://localhost:3003/videonode/:path*" },
            { source: "/subtitle", destination: "http://localhost:3003/subtitle" },
            // vidsrc.su Chromium relay (mini-services/vidsrc-su-relay) —
            // TMDB-ID HLS source; XTransformPort stays in the query for the
            // Caddy preview path (rewrite covers direct :3000 access).
            { source: "/resolve/:path*", destination: "http://localhost:3006/resolve/:path*" },
            { source: "/resolve", destination: "http://localhost:3006/resolve" },
          ];
        },
      }
    : {}),
};

export default nextConfig;
