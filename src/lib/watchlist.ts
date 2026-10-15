// Watchlist — localStorage-backed bookmark list.
//
// Complements Continue Watching:
//  - Continue Watching = "I started this, resume it"
//  - Watchlist         = "I want to watch this later"
//
// Same storage pattern as watch-progress.ts: capped list, LRU by addedAt,
// safe for SSR (no-ops on server). Movie/series entries share the same
// list, keyed by kind:tmdbId.

export type WatchKind = "movie" | "tv";

export type WatchlistEntry = {
  tmdbId: number;
  kind: WatchKind;
  title: string;
  posterPath: string | null;
  backdropPath: string | null;
  releaseYear: string;  // for display
  voteAverage: number;   // for the rating badge
  addedAt: number;       // epoch ms (for LRU sort)
};

const STORAGE_KEY = "nobar:watchlist";
const MAX_ENTRIES = 100;

function isClient(): boolean {
  return typeof window !== "undefined" && typeof localStorage !== "undefined";
}

function read(): WatchlistEntry[] {
  if (!isClient()) return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e) => e && typeof e.tmdbId === "number" && typeof e.kind === "string"
    );
  } catch {
    return [];
  }
}

function write(entries: WatchlistEntry[]): void {
  if (!isClient()) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(0, MAX_ENTRIES)));
  } catch {
    // Silently ignore quota errors.
  }
}

function keyOf(tmdbId: number, kind: WatchKind): string {
  return `${kind}:${tmdbId}`;
}

/** Returns true if the title is in the watchlist. */
export function isInWatchlist(tmdbId: number, kind: WatchKind): boolean {
  if (!isClient()) return false;
  const k = keyOf(tmdbId, kind);
  return read().some((e) => keyOf(e.tmdbId, e.kind) === k);
}

/** Add a title to the watchlist. No-op if already present. */
export function addToWatchlist(entry: Omit<WatchlistEntry, "addedAt">): void {
  if (!isClient()) return;
  const entries = read();
  const k = keyOf(entry.tmdbId, entry.kind);
  if (entries.some((e) => keyOf(e.tmdbId, e.kind) === k)) return;
  entries.unshift({ ...entry, addedAt: Date.now() });
  write(entries);
}

/** Remove a title from the watchlist. No-op if not present. */
export function removeFromWatchlist(tmdbId: number, kind: WatchKind): void {
  if (!isClient()) return;
  const k = keyOf(tmdbId, kind);
  const filtered = read().filter((e) => keyOf(e.tmdbId, e.kind) !== k);
  write(filtered);
}

/** Toggle watchlist membership. Returns the NEW membership state. */
export function toggleWatchlist(entry: Omit<WatchlistEntry, "addedAt">): boolean {
  if (!isClient()) return false;
  if (isInWatchlist(entry.tmdbId, entry.kind)) {
    removeFromWatchlist(entry.tmdbId, entry.kind);
    return false;
  }
  addToWatchlist(entry);
  return true;
}

/** Get the full watchlist (most-recently-added first). */
export function getWatchlist(limit: number = 50): WatchlistEntry[] {
  if (!isClient()) return [];
  return read().slice(0, limit);
}

/** Count of watchlist entries (for badge display). */
export function getWatchlistCount(): number {
  if (!isClient()) return 0;
  return read().length;
}

export { STORAGE_KEY };
