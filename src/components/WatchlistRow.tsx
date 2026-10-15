"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Trash2, Play, Star, Tv, Film } from "lucide-react";
import {
  getWatchlist,
  removeFromWatchlist,
  type WatchlistEntry,
} from "@/lib/watchlist";
import {
  posterUrl,
  buildMovieSlug,
  buildSeriesSlug,
} from "@/lib/tmdb";

/**
 * WatchlistRow — horizontal scroll row of bookmarked titles.
 *
 * Placed below Continue Watching on the home page. Each card shows
 * poster, title, year, rating badge, and a remove button (X on hover).
 * Clicking the card navigates to the title's detail page.
 *
 * Renders ONLY when the watchlist has entries (no empty state — the
 * Continue Watching row above already handles the "no history" case,
 * and showing two empty prompts would be redundant).
 */
export function WatchlistRow() {
  const [entries, setEntries] = useState<WatchlistEntry[]>([]);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
    setEntries(getWatchlist(24));
    // Refresh when the tab regains focus — user may have toggled in
    // another tab or just added from a movie detail page.
    const onFocus = () => setEntries(getWatchlist(24));
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  if (!mounted || entries.length === 0) return null;

  const remove = (e: React.MouseEvent, entry: WatchlistEntry) => {
    // Stop the click from also navigating via the parent <Link>.
    e.preventDefault();
    e.stopPropagation();
    removeFromWatchlist(entry.tmdbId, entry.kind);
    setEntries(getWatchlist(24));
  };

  const clearAll = () => {
    entries.forEach((e) => removeFromWatchlist(e.tmdbId, e.kind));
    setEntries([]);
  };

  return (
    <section
      id="watchlist"
      className="w-full bg-black px-3 sm:px-5 py-8 section-enter"
      aria-label="Watchlist Saya"
    >
      <div className="max-w-[1520px] mx-auto">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
          <h2 className="text-white text-2xl font-bold font-display flex items-center gap-3">
            <span className="w-1 h-6 bg-brand-500 rounded-full"></span>
            Watchlist Saya
            <span className="text-sm font-normal text-gray-400">
              {entries.length} judul
            </span>
          </h2>
          <button
            onClick={clearAll}
            className="self-start sm:self-auto inline-flex items-center gap-2 text-xs font-semibold text-gray-400 hover:text-white glass-clear hover:bg-white/15 glass-press px-3 py-1.5 rounded-full transition"
            aria-label="Hapus semua watchlist"
          >
            <Trash2 className="w-3.5 h-3.5" />
            Hapus Semua
          </button>
        </div>

        <div className="flex gap-4 overflow-x-auto pb-4 pt-2 -mx-1 px-1 snap-x scroll-row">
          {entries.map((e) => {
            const href =
              e.kind === "tv"
                ? `/series/${buildSeriesSlug({ name: e.title, id: e.tmdbId })}/`
                : `/movie/${buildMovieSlug({ title: e.title, id: e.tmdbId })}/`;
            const poster = e.posterPath ? posterUrl(e.posterPath, "sm") : null;

            return (
              <Link
                key={`${e.kind}:${e.tmdbId}`}
                href={href}
                className="group flex-none w-40 md:w-44 snap-start"
              >
                <div className="relative aspect-[2/3] rounded-lg overflow-hidden ring-1 ring-white/5 bg-ink-800 group-hover:border-brand-500/50 transition">
                  {poster ? (
                    <img
                      src={poster}
                      alt={e.title}
                      loading="lazy"
                      className="w-full h-full object-cover group-hover:scale-105 transition duration-500"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center bg-gradient-to-br from-ink-800 to-ink-900">
                      {e.kind === "tv" ? (
                        <Tv className="w-8 h-8 text-gray-600" />
                      ) : (
                        <Film className="w-8 h-8 text-gray-600" />
                      )}
                    </div>
                  )}

                  {/* Gradient overlay */}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/20 to-transparent" />

                  {/* Kind badge (top-left) */}
                  <div className="absolute top-2 left-2 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold glass-regular glass-specular relative text-white">
                    {e.kind === "tv" ? (
                      <Tv className="w-2.5 h-2.5" />
                    ) : (
                      <Film className="w-2.5 h-2.5" />
                    )}
                    {e.kind === "tv" ? "TV" : "Film"}
                  </div>

                  {/* Rating badge (top-right) */}
                  {e.voteAverage > 0 && (
                    <div className="absolute top-2 right-2 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold glass-regular glass-specular relative text-yellow-400">
                      <Star className="w-2.5 h-2.5 fill-yellow-400" />
                      {e.voteAverage.toFixed(1)}
                    </div>
                  )}

                  {/* Remove button (top-right, always visible for discoverability) */}
                  <button
                    onClick={(ev) => remove(ev, e)}
                    className="absolute top-8 right-2 w-6 h-6 rounded-full glass-regular hover:bg-accent-500/40 glass-press flex items-center justify-center text-white transition opacity-0 group-hover:opacity-100"
                    aria-label={`Hapus ${e.title} dari watchlist`}
                    title="Hapus dari watchlist"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>

                  {/* Play button (center, on hover) */}
                  <div className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition">
                    <div className="w-11 h-11 rounded-full bg-brand-500/90 glass-specular relative flex items-center justify-center shadow-lg shadow-brand-500/40">
                      <Play className="w-5 h-5 text-white fill-white ml-0.5" />
                    </div>
                  </div>

                  {/* Title + year (bottom) */}
                  <div className="absolute bottom-2 left-2 right-2">
                    <div className="text-xs font-semibold text-white truncate drop-shadow">
                      {e.title}
                    </div>
                    {e.releaseYear && (
                      <div className="text-[10px] text-gray-300 mt-0.5">
                        {e.releaseYear}
                      </div>
                    )}
                  </div>
                </div>
              </Link>
            );
          })}
        </div>
      </div>
    </section>
  );
}
