"use client";

import { useEffect, useState, useCallback } from "react";
import { Bookmark, BookmarkCheck } from "lucide-react";
import {
  toggleWatchlist,
  isInWatchlist,
  type WatchKind,
  type WatchlistEntry,
} from "@/lib/watchlist";

type WatchlistButtonProps = {
  tmdbId: number;
  kind: WatchKind;
  title: string;
  posterPath?: string | null;
  backdropPath?: string | null;
  releaseYear?: string;
  voteAverage?: number;
};

/**
 * WatchlistButton — pill button that toggles a title in/out of the
 * localStorage watchlist. Visual state (filled vs outline bookmark)
 * reflects current membership. Designed to match the existing movie-page
 * action button row (h-11 w-11 rounded-full, white/10 background).
 *
 * SSR-safe: renders the default (unbookmarked) state on the server and
 * hydrates the real state on mount.
 */
export function WatchlistButton({
  tmdbId,
  kind,
  title,
  posterPath,
  backdropPath,
  releaseYear = "",
  voteAverage = 0,
}: WatchlistButtonProps) {
  const [inList, setInList] = useState(false);
  const [mounted, setMounted] = useState(false);

  // Hydrate from localStorage on mount (SSR-safe).
  useEffect(() => {
    setMounted(true);
    setInList(isInWatchlist(tmdbId, kind));
  }, [tmdbId, kind]);

  const onClick = useCallback(() => {
    const entry: Omit<WatchlistEntry, "addedAt"> = {
      tmdbId,
      kind,
      title,
      posterPath: posterPath || null,
      backdropPath: backdropPath || null,
      releaseYear,
      voteAverage,
    };
    const nowIn = toggleWatchlist(entry);
    setInList(nowIn);
  }, [tmdbId, kind, title, posterPath, backdropPath, releaseYear, voteAverage]);

  // Before mount, render a neutral state to avoid hydration mismatch.
  const active = mounted && inList;

  return (
    <button
      onClick={onClick}
      aria-label={active ? "Hapus dari Watchlist" : "Tambah ke Watchlist"}
      aria-pressed={active}
      title={active ? "Hapus dari Watchlist" : "Tambah ke Watchlist"}
      className={`font-medium h-11 w-11 rounded-full flex items-center justify-center transition ${
        active
          ? "bg-brand-500/90 hover:bg-brand-600/90 text-white shadow-lg shadow-brand-500/30 glass-press relative glass-specular"
          : "glass-clear hover:bg-white/15 text-white glass-press relative glass-specular"
      }`}
    >
      {active ? (
        <BookmarkCheck className="w-4 h-4" />
      ) : (
        <Bookmark className="w-4 h-4" />
      )}
    </button>
  );
}
