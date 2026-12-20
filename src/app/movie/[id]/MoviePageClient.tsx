"use client";

// MoviePageClient — client-side rendering version of the movie detail page.
//
// Migration context:
//   Previously a server component that awaited `fetchMovieDetail(movieId)`
//   from `@/lib/tmdb` (which uses server-only `process.env.TMDB_API_KEY`),
//   exported `generateMetadata()` for dynamic `<title>` / OG tags, and used
//   server-side `notFound()` + `redirect()`.
//
//   For GitHub Pages static export (`output: "export"` in next.config.ts) we
//   cannot do server-side data fetching, so this component is now a client
//   component that resolves the movie detail on mount via
//   `fetchMovieDetailClient(id)` from `@/lib/tmdb-client` (browser fetch to
//   the public TMDB API endpoint with the public NEXT_PUBLIC_TMDB_API_KEY).
//
//   Pure utility helpers (posterUrl, backdropUrl, formatRuntime, formatYear,
//   formatViews, buildMovieSlug, extractIdFromSlug) and TMDB types are still
//   imported from `@/lib/tmdb` because that module is browser-safe per its
//   header comment (only server-only API is `process.env`, which is guarded).
//
//   The page.tsx wrapper in this folder imports `MoviePageClient` by name and
//   also exports `generateStaticParams() = []` so Next.js knows not to
//   pre-render any IDs — every movie page is rendered on the client at
//   runtime via this component.

import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import {
  Play,
  ArrowLeft,
  Star,
  Heart,
  Bookmark,
  Share2,
  Film,
} from "lucide-react";
import {
  backdropUrl,
  posterUrl,
  formatRuntime,
  formatYear,
  formatViews,
  buildMovieSlug,
  extractIdFromSlug,
  type TMDBMovieDetail,
} from "@/lib/tmdb";
import { fetchMovieDetailClient } from "@/lib/tmdb-client";
import { NativePlayer } from "@/components/NativePlayer";
import { WatchPartyButton } from "@/components/WatchPartyButton";
import { Navbar } from "@/components/Navbar";

// Tagged-union state machine for the fetch lifecycle. Narrower than four
// separate useState booleans — guarantees we never render the body before
// data arrives and gives the renderer an exhaustive switch surface.
type LoadState =
  | { status: "loading" }
  | { status: "notfound" }
  | { status: "error"; message: string }
  | { status: "ready"; detail: TMDBMovieDetail };

export function MoviePageClient() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const [state, setState] = useState<LoadState>({ status: "loading" });

  // Get movie ID from URL params OR parse from window.location (GitHub Pages SPA)
  function getMovieSlug(): string {
    const paramSlug = params?.id;
    if (paramSlug && paramSlug !== "preview") return paramSlug;
    // Fallback: parse from URL when served via GitHub Pages 404.html
    const basePath = process.env.NEXT_PUBLIC_BASE_PATH || "";
    let path = typeof window !== "undefined" ? window.location.pathname : "";
    if (basePath && path.startsWith(basePath)) path = path.slice(basePath.length);
    const match = path.match(/\/movie\/(.+?)(?:\/?)(?:\?.*)?$/);
    return match ? match[1] : "";
  }

  useEffect(() => {
    const slug = getMovieSlug();
    const movieId = extractIdFromSlug(slug);
    if (!movieId) {
      setState({ status: "notfound" });
      return;
    }

    let cancelled = false;
    setState({ status: "loading" });

    fetchMovieDetailClient(movieId)
      .then((detail) => {
        if (cancelled) return;

        // ── Anti-Fake Movie Filter (Lightweight 100% Absolute Filter v3.0) ──
        // Same logic as the original server component. Note:
        // fetchMovieDetailClient intentionally omits external_ids (per Task 1
        // spec to keep the browser payload smaller), so the imdbId branch
        // usually falls through to the poster/popularity fallbacks.
        const imdbId =
          (detail as { external_ids?: { imdb_id?: string }; imdb_id?: string })
            .external_ids?.imdb_id ||
          (detail as { imdb_id?: string }).imdb_id;
        const popularity =
          (detail as { popularity?: number }).popularity || 0;
        const isFakeMovie =
          // Step 2: Released + runtime=0 + no IMDB → 100% fake
          (detail.status === "Released" &&
            (detail.runtime === 0 || detail.runtime == null) &&
            !imdbId) ||
          // Additional: no IMDB ID + no poster + low popularity → fake
          (!imdbId && !detail.poster_path && popularity < 2);
        if (isFakeMovie) {
          setState({ status: "notfound" });
          return;
        }

        // Redirect to canonical slug if URL doesn't match (SEO + clean URLs).
        // Client-side equivalent of the server `redirect()` call.
        const canonicalSlug = buildMovieSlug(detail);
        if (slug !== canonicalSlug) {
          router.replace(`/movie/${canonicalSlug}`);
          return;
        }

        setState({ status: "ready", detail });
      })
      .catch((err) => {
        if (cancelled) return;
        console.error("fetchMovieDetailClient failed:", err);
        setState({
          status: "error",
          message: err instanceof Error ? err.message : "Gagal memuat film.",
        });
      });

    return () => {
      cancelled = true;
    };
  }, [params?.id, router]);

  // ─── Loading state ────────────────────────────────────────────────────
  if (state.status === "loading") {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-ink-950 text-white">
        <div className="w-10 h-10 border-2 border-white/20 border-t-brand-500 rounded-full animate-spin mb-3" />
        <p className="text-sm text-gray-400">Memuat film...</p>
      </div>
    );
  }

  // ─── Not-found state (replaces server-side notFound()) ────────────────
  if (state.status === "notfound") {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-ink-950 text-white px-4 text-center">
        <h1 className="text-2xl font-bold mb-2">Film Tidak Ditemukan</h1>
        <p className="text-sm text-gray-400 mb-6">
          Film yang kamu cari tidak tersedia atau telah dihapus.
        </p>
        <Link
          href="/movie/"
          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-brand-500 hover:bg-brand-600 text-sm font-semibold transition"
        >
          <ArrowLeft className="w-4 h-4" />
          Kembali ke Daftar Film
        </Link>
      </div>
    );
  }

  // ─── Error state ──────────────────────────────────────────────────────
  if (state.status === "error") {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-ink-950 text-white px-4 text-center">
        <h1 className="text-2xl font-bold mb-2">Gagal Memuat Film</h1>
        <p className="text-sm text-gray-400 mb-6">{state.message}</p>
        <Link
          href="/movie/"
          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-brand-500 hover:bg-brand-600 text-sm font-semibold transition"
        >
          <ArrowLeft className="w-4 h-4" />
          Kembali ke Daftar Film
        </Link>
      </div>
    );
  }

  // ─── Ready state — render the full movie detail page ──────────────────
  const detail = state.detail;
  const title = detail.title || detail.name || "Untitled";
  const director = detail.credits?.crew?.find((p) => p.job === "Director")?.name;
  const cast = (detail.credits?.cast || []).slice(0, 12);
  // Filter fake movies from similar list (no poster = likely spam)
  const similar = (detail.similar?.results || [])
    .filter((m) => m.poster_path)
    .slice(0, 12);
  const genres = detail.genres || [];
  const backdrop = backdropUrl(detail.backdrop_path, "w1280");
  const trailerKey = detail.videos?.results?.find(
    (v) => v.type === "Trailer" && v.site === "YouTube"
  )?.key;

  // ─── SEO: JSON-LD structured data (schema.org/Movie) ────────────────────
  // Renders as <script type="application/ld+json"> for rich results
  // (rating stars, genre, release date in Google search).
  const jsonLd: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "Movie",
    name: title,
    description: detail.overview || "",
    image: backdrop,
    datePublished: detail.release_date || undefined,
    genre: genres.map((g) => g.name),
  };
  if (detail.vote_average && detail.vote_average > 0) {
    jsonLd.aggregateRating = {
      "@type": "AggregateRating",
      ratingValue: detail.vote_average,
      ratingCount: detail.vote_count ?? 0,
    };
  }

  return (
    <div className="min-h-screen flex flex-col bg-ink-950 text-white">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      {/* ── Preconnect hints: warm TCP+TLS to CDN domains before video element mounts ──
          Saves ~200-500ms on first byte (browser pre-handshakes with hakunaymatata
          CDN during React render, so the first MPD/MP4 chunk fetch is instant). */}
      <link rel="preconnect" href="https://sbcdnw.hakunaymatata.com" crossOrigin="anonymous" />
      <link rel="preconnect" href="https://bcdnxw.hakunaymatata.com" crossOrigin="anonymous" />
      <link rel="preconnect" href="https://image.tmdb.org" crossOrigin="anonymous" />
      <Navbar>
        <Link
          href="/movie/"
          className="inline-flex items-center gap-2 text-sm text-gray-300 hover:text-white transition"
        >
          <ArrowLeft className="w-4 h-4" />
          <span className="hidden sm:inline">Kembali</span>
        </Link>
      </Navbar>

      {/* ─── Backdrop Section (idlixku pattern) ─── */}
      <section className="relative w-full h-[65svh] min-h-[420px] overflow-hidden">
        {backdrop ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={backdrop}
            alt={title}
            fetchPriority="high"
            loading="eager"
            className="absolute inset-0 w-full h-full object-cover opacity-90"
          />
        ) : (
          <div className="absolute inset-0 bg-ink-900" />
        )}
        {/* idlixku detail gradient — 5-stop heavier than homepage */}
        <div
          className="absolute inset-0 pointer-events-none"
          style={{
            background:
              "linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.15) 35%, rgba(0,0,0,0.5) 60%, rgba(0,0,0,0.9) 85%, #1E2022 100%)",
          }}
        />
      </section>

      {/* ─── Detail Content (idlixku pull-up overlap) ─── */}
      <div className="relative z-10 -mt-32 md:-mt-40 lg:-mt-60">
        <div className="max-w-[1920px] mx-auto px-4 sm:px-6 lg:px-12">
          <div className="max-w-2xl">
            {/* Title (large) */}
            <h1 className="font-display text-3xl sm:text-5xl lg:text-6xl font-extrabold leading-[1.05] tracking-tight text-balance drop-shadow-2xl mb-4">
              {title}
            </h1>

            {/* Genre pills row */}
            {genres.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 mb-4">
                {genres.slice(0, 3).map((g) => (
                  <span
                    key={g.id}
                    className="text-xs font-semibold px-2.5 py-1 rounded-full glass-clear glass-specular relative text-gray-100"
                  >
                    {g.name}
                  </span>
                ))}
              </div>
            )}

            {/* Action buttons — idlixku pills */}
            <div className="flex flex-wrap items-center gap-3 mb-5">
              <a
                href="#player"
                className="hero-cta-primary text-white font-semibold h-11 px-7 rounded-full flex items-center gap-2 transition-all shadow-lg shadow-brand-500/30 group"
              >
                <Play className="w-4 h-4 fill-white group-hover:scale-110 transition-transform" />
                <span>Watch Now</span>
              </a>
              {trailerKey && (
                <a
                  href={`https://www.youtube.com/watch?v=${trailerKey}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="glass-clear hover:bg-white/15 glass-press relative glass-specular text-white font-semibold h-11 w-11 rounded-full flex items-center justify-center"
                  aria-label="Trailer"
                >
                  <Film className="w-4 h-4" />
                </a>
              )}
              <WatchPartyButton />
              <button className="glass-clear hover:bg-white/15 glass-press relative glass-specular text-white font-medium h-11 w-11 rounded-full flex items-center justify-center" aria-label="Watchlist">
                <Bookmark className="w-4 h-4" />
              </button>
              <button className="glass-clear hover:bg-white/15 glass-press relative glass-specular text-white font-medium h-11 w-11 rounded-full flex items-center justify-center" aria-label="Like">
                <Heart className="w-4 h-4" />
              </button>
              <button className="glass-clear hover:bg-white/15 glass-press relative glass-specular text-white font-medium h-11 w-11 rounded-full flex items-center justify-center" aria-label="Share">
                <Share2 className="w-4 h-4" />
              </button>
            </div>

            {/* Metadata row */}
            <div className="flex items-center flex-wrap gap-3 mb-2 text-sm text-gray-300">
              {detail.vote_average && (
                <span className="inline-flex items-center gap-1 font-bold">
                  <Star className="w-3.5 h-3.5 fill-yellow-500 text-yellow-500" />
                  <span className="text-yellow-500">{detail.vote_average.toFixed(1)}</span>
                </span>
              )}
              <span>{formatYear(detail.release_date)}</span>
              <span>{formatRuntime(detail.runtime)}</span>
              <span>{formatViews(detail.vote_count)} suara</span>
              {detail.status && <span className="text-brand-400">{detail.status}</span>}
            </div>

            {/* Tagline */}
            {detail.tagline && (
              <p className="text-gray-400 italic text-sm mb-3 mt-2">{detail.tagline}</p>
            )}

            {/* Synopsis (truncated in hero) */}
            {detail.overview && (
              <p className="text-gray-300 text-sm leading-relaxed max-w-3xl line-clamp-3 mb-6">
                {detail.overview}
              </p>
            )}
          </div>
        </div>
      </div>

      {/* ─── Body Content (clean spacing, no overlap) ─── */}
      <main className="flex-1 max-w-7xl mx-auto w-full px-6 md:px-12 lg:px-16 pt-10 pb-8 space-y-10">
        {/* Player — native player (direct MP4, no ads) + embed fallback */}
        <div id="player" className="space-y-4 scroll-mt-20">
          <h2 className="text-lg font-bold text-white font-display flex items-center gap-3"><span className="w-1 h-5 bg-brand-500 rounded-full"></span>Player</h2>
          <NativePlayer
            tmdbId={detail.id}
            title={title}
            kind="movie"
            year={formatYear(detail.release_date)}
            runtimeMin={detail.runtime || undefined}
          />
        </div>

        {/* Overview + Info grid */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          {/* Synopsis — full text (hero shows truncated version) */}
          <div className="lg:col-span-2 space-y-4">
            <h2 className="text-lg font-bold text-white font-display flex items-center gap-3">
              <span className="w-1 h-5 bg-brand-500 rounded-full"></span>Synopsis
            </h2>
            <div className="glass-regular rounded-2xl p-6 glass-specular relative">
              <p className="text-sm text-gray-300 leading-relaxed">
                {detail.overview || "Tidak ada deskripsi untuk film ini."}
              </p>
            </div>
          </div>

          {/* Info sidebar */}
          <div className="space-y-4">
            <h2 className="text-lg font-bold text-white font-display flex items-center gap-3">
              <span className="w-1 h-5 bg-brand-500 rounded-full"></span>Info
            </h2>
            <div className="glass-regular rounded-2xl p-5 glass-specular relative space-y-3 text-sm">
              {director && (
                <div className="flex justify-between gap-4">
                  <span className="text-gray-500">Sutradara</span>
                  <span className="text-white text-right">{director}</span>
                </div>
              )}
              <div className="flex justify-between gap-4">
                <span className="text-gray-500">Tahun</span>
                <span className="text-white">{formatYear(detail.release_date)}</span>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-gray-500">Durasi</span>
                <span className="text-white">{formatRuntime(detail.runtime)}</span>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-gray-500">Rating</span>
                <span className="text-white">
                  {detail.vote_average ? detail.vote_average.toFixed(1) : "—"}
                </span>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-gray-500">Suara</span>
                <span className="text-white">{formatViews(detail.vote_count)}</span>
              </div>
              {detail.status && (
                <div className="flex justify-between gap-4">
                  <span className="text-gray-500">Status</span>
                  <span className="text-white">{detail.status}</span>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Cast section — idlixku style: horizontal scroll, circular avatars */}
        {cast.length > 0 && (
          <div className="mt-10">
            <h2 className="text-lg sm:text-xl font-bold text-white mb-5 font-display flex items-center gap-3"><span className="w-1 h-5 bg-brand-500 rounded-full"></span>Cast</h2>
            <div className="flex gap-5 sm:gap-6 overflow-x-auto pb-4 -mx-1 px-1 scroll-row">
              {cast.map((p) => {
                const initial = (p.name || "?").charAt(0);
                return (
                  <div key={p.id} className="flex-shrink-0 w-24 sm:w-28 text-center group">
                    {p.profile_path ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={posterUrl(p.profile_path)}
                        alt={p.name}
                        loading="lazy"
                        className="w-20 h-20 sm:w-24 sm:h-24 rounded-full object-cover mx-auto ring-2 ring-white/10 group-hover:ring-brand-500/50 transition-all group-hover:scale-105"
                      />
                    ) : (
                      <div className="w-20 h-20 sm:w-24 sm:h-24 rounded-full bg-ink-700 ring-2 ring-white/10 flex items-center justify-center text-2xl font-bold text-gray-400 mx-auto group-hover:ring-brand-500/50 transition">
                        {initial}
                      </div>
                    )}
                    <p className="text-sm font-medium text-white mt-2.5 line-clamp-2 leading-tight group-hover:text-brand-400 transition-colors">
                      {p.name}
                    </p>
                    {p.character && (
                      <p className="text-xs text-gray-500 mt-1 line-clamp-1">{p.character}</p>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Similar movies */}
        {similar.length > 0 && (
          <div className="space-y-4">
            <h2 className="text-lg font-bold text-white font-display flex items-center gap-3"><span className="w-1 h-5 bg-brand-500 rounded-full"></span>Similar Movies</h2>
            <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-4">
              {similar.map((m) => {
                const similarTitle = m.title || m.name || "Untitled";
                return (
                  <Link
                    key={m.id}
                    href={`/movie/${buildMovieSlug(m)}`}
                    className="group text-left"
                  >
                    <div className="relative aspect-[2/3] rounded-lg overflow-hidden glass-regular group-hover:ring-2 group-hover:ring-brand-500/50 transition">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={posterUrl(m.poster_path)}
                        alt={similarTitle}
                        loading="lazy"
                        className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                      />
                      <div className="absolute inset-0 bg-gradient-to-t from-black/80 to-transparent" />
                      <span className="absolute bottom-2 left-2 text-[10px] font-semibold text-white flex items-center gap-1">
                        <Star className="w-2.5 h-2.5 fill-yellow-500 text-yellow-500" />
                        {m.vote_average ? m.vote_average.toFixed(1) : "—"}
                      </span>
                    </div>
                    <h3 className="mt-2 text-xs font-medium text-gray-300 group-hover:text-white transition line-clamp-2 leading-tight">
                      {similarTitle}
                    </h3>
                    <p className="text-[10px] text-gray-500">{formatYear(m.release_date)}</p>
                  </Link>
                );
              })}
            </div>
          </div>
        )}
      </main>

      {/* Footer */}
      <footer className="border-t border-white/5 py-6 mt-auto">
        <div className="max-w-7xl mx-auto px-6 md:px-12 lg:px-16 text-center">
          <p className="text-xs text-gray-500">
            © 2025 Nobar Project. Data film dari{" "}
            <a
              href="https://www.themoviedb.org/"
              target="_blank"
              rel="noopener noreferrer"
              className="underline hover:text-gray-400 transition"
            >
              TMDB
            </a>
            .
          </p>
        </div>
      </footer>
    </div>
  );
}
