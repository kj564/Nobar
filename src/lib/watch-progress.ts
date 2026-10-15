// Continue Watching — localStorage-backed watch-progress tracker.
//
// Tracks playback position for movies + series so users can resume.
// Entries are capped (max 24) and pruned by updatedAt (LRU).
// Progress is saved on a throttled timeupdate from NativePlayer and
// restored on mount. The home page renders a "Continue Watching" row
// from this list.

export type WatchKind = "movie" | "tv";

export type WatchProgressEntry = {
  tmdbId: number;
  kind: WatchKind;
  title: string;
  posterPath: string | null;
  backdropPath: string | null;
  season?: number;
  episode?: number;
  currentTime: number; // seconds
  duration: number;     // seconds (0 if unknown)
  updatedAt: number;    // epoch ms
};

const STORAGE_KEY = "nobar:watch-progress";
const MAX_ENTRIES = 24;
const MIN_PROGRESS_TO_SAVE = 5;   // don't save if < 5s watched
const COMPLETE_THRESHOLD = 0.95;  // >= 95% → mark complete (remove)

function isClient(): boolean {
  return typeof window !== "undefined" && typeof localStorage !== "undefined";
}

function read(): WatchProgressEntry[] {
  if (!isClient()) return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e) => e && typeof e.tmdbId === "number" && typeof e.currentTime === "number"
    );
  } catch {
    return [];
  }
}

function write(entries: WatchProgressEntry[]): void {
  if (!isClient()) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(0, MAX_ENTRIES)));
  } catch {
    // localStorage may be full or blocked — silently ignore.
  }
}

/** Returns a stable key for a movie/series+episode entry. */
function entryKey(e: Pick<WatchProgressEntry, "tmdbId" | "kind" | "season" | "episode">): string {
  if (e.kind === "tv") return `${e.kind}:${e.tmdbId}:${e.season || 1}:${e.episode || 1}`;
  return `${e.kind}:${e.tmdbId}`;
}

/**
 * Save (or update) progress for a title. Called from NativePlayer's
 * throttled timeupdate handler. No-ops if progress is too small, and
 * REMOVES the entry if progress crosses the completion threshold (so
 * finished titles don't clutter the Continue Watching row).
 */
export function saveWatchProgress(entry: WatchProgressEntry): void {
  if (!isClient()) return;
  if (entry.currentTime < MIN_PROGRESS_TO_SAVE) return;

  // Completed → remove from continue-watching (don't keep finished titles).
  if (entry.duration > 0 && entry.currentTime / entry.duration >= COMPLETE_THRESHOLD) {
    removeWatchProgress(entry.tmdbId, entry.kind, entry.season, entry.episode);
    return;
  }

  const entries = read();
  const key = entryKey(entry);
  const idx = entries.findIndex((e) => entryKey(e) === key);
  const updated: WatchProgressEntry = { ...entry, updatedAt: Date.now() };
  if (idx >= 0) {
    entries[idx] = updated;
  } else {
    entries.unshift(updated);
  }
  // Sort by recency and cap.
  entries.sort((a, b) => b.updatedAt - a.updatedAt);
  write(entries);
}

/** Remove a single entry (by tmdbId + kind + optional season/episode). */
export function removeWatchProgress(
  tmdbId: number,
  kind: WatchKind,
  season?: number,
  episode?: number
): void {
  if (!isClient()) return;
  const entries = read();
  const key = entryKey({ tmdbId, kind, season, episode });
  const filtered = entries.filter((e) => entryKey(e) !== key);
  if (filtered.length !== entries.length) write(filtered);
}

/** Get progress for a specific title (for resume-on-mount in the player). */
export function getWatchProgress(
  tmdbId: number,
  kind: WatchKind,
  season?: number,
  episode?: number
): WatchProgressEntry | null {
  if (!isClient()) return null;
  const entries = read();
  const key = entryKey({ tmdbId, kind, season, episode });
  return entries.find((e) => entryKey(e) === key) || null;
}

/** Get the Continue Watching list (most-recent first), excluding completed. */
export function getContinueWatching(limit: number = 12): WatchProgressEntry[] {
  if (!isClient()) return [];
  const entries = read();
  // Already filtered at save-time, but double-check duration ratio.
  const active = entries.filter(
    (e) => e.duration === 0 || e.currentTime / e.duration < COMPLETE_THRESHOLD
  );
  return active.slice(0, limit);
}

/** Format seconds as H:MM:SS or M:SS for display. */
export function formatTimecode(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const s = Math.floor(seconds % 60);
  const m = Math.floor((seconds / 60) % 60);
  const h = Math.floor(seconds / 3600);
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Percentage watched (0-100), for progress bar width. */
export function progressPercent(e: WatchProgressEntry): number {
  if (e.duration <= 0) return 0;
  return Math.min(100, Math.max(0, (e.currentTime / e.duration) * 100));
}

export { STORAGE_KEY };
