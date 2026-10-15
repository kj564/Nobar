"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { History, Trash2, Play, Tv, Film } from "lucide-react";
import {
  getContinueWatching,
  removeWatchProgress,
  progressPercent,
  formatTimecode,
  type WatchProgressEntry,
} from "@/lib/watch-progress";
import { posterUrl, buildMovieSlug, buildSeriesSlug } from "@/lib/tmdb";

/**
 * ContinueWatching — horizontal row of titles the user has started but
 * not finished. Reads from localStorage (populated by NativePlayer's
 * throttled timeupdate handler). Shows a progress bar + resume timecode
 * on each card. Renders only when there is at least one entry.
 *
 * Placed directly below the hero banner on the home page (Netflix-style
 * "Continue Watching" is the most prominent resume surface).
 */
export function ContinueWatching() {
  const [entries, setEntries] = useState<WatchProgressEntry[]>([]);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
    setEntries(getContinueWatching(12));
    // Refresh when the tab regains focus (user may have watched in another tab).
    const onFocus = () => setEntries(getContinueWatching(12));
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  // Don't render on the server (localStorage is client-only) and don't
  // render if empty — avoids a jarring empty section on first visit.
  if (!mounted || entries.length === 0) return null;

  const clearAll = () => {
    // Remove every entry one-by-one so the shared store stays consistent.
    entries.forEach((e) =>
      removeWatchProgress(e.tmdbId, e.kind, e.season, e.episode)
    );
    setEntries([]);
  };

  return (
    <section
      id="continue-watching"
      className="w-full bg-black px-3 sm:px-5 py-8 section-enter"
      aria-label="Lanjut Menonton"
    >
      <div className="max-w-[1520px] mx-auto">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
          <h2 className="text-white text-2xl font-bold font-display flex items-center gap-3">
            <span className="w-1 h-6 bg-brand-500 rounded-full"></span>
            Lanjut Menonton
          </h2>
          <button
            onClick={clearAll}
            className="self-start sm:self-auto inline-flex items-center gap-2 text-xs font-semibold text-gray-400 hover:text-white glass-clear hover:bg-white/15 glass-press px-3 py-1.5 rounded-full transition"
            aria-label="Hapus semua riwayat tontonan"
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
            const pct = progressPercent(e);
            const remaining = Math.max(0, (e.duration || 0) - e.currentTime);
            const poster = e.posterPath
              ? posterUrl(e.posterPath, "sm")
              : null;

            return (
              <Link
                key={`${e.kind}:${e.tmdbId}:${e.season || 1}:${e.episode || 1}`}
                href={href}
                className="group flex-none w-44 md:w-52 snap-start"
              >
                <div className="relative aspect-video rounded-lg overflow-hidden ring-1 ring-white/5 bg-ink-800 group-hover:border-brand-500/50 transition">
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

                  {/* Dark gradient overlay for legibility */}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/10 to-transparent" />

                  {/* Play button (center) */}
                  <div className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition">
                    <div className="w-11 h-11 rounded-full bg-brand-500/90 glass-specular relative flex items-center justify-center shadow-lg shadow-brand-500/40">
                      <Play className="w-5 h-5 text-white fill-white ml-0.5" />
                    </div>
                  </div>

                  {/* Title + timecode (bottom-left) */}
                  <div className="absolute bottom-2 left-2 right-2">
                    <div className="text-xs font-semibold text-white truncate drop-shadow">
                      {e.title}
                      {e.kind === "tv" && e.season && e.episode
                        ? ` · S${e.season}E${e.episode}`
                        : ""}
                    </div>
                    <div className="text-[10px] text-gray-300 mt-0.5 flex items-center gap-1">
                      <History className="w-3 h-3" />
                      {e.duration > 0
                        ? `${formatTimecode(e.currentTime)} / ${formatTimecode(e.duration)}`
                        : `${formatTimecode(e.currentTime)} tersisa`}
                    </div>
                  </div>

                  {/* Progress bar (bottom edge) */}
                  {pct > 0 && (
                    <div className="absolute bottom-0 inset-x-0 h-1 bg-white/15">
                      <div
                        className="h-full bg-brand-500"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  )}
                </div>
              </Link>
            );
          })}
        </div>
      </div>
    </section>
  );
}
