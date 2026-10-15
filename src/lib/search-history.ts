// Search History — localStorage-backed list of recent search queries.
//
// Keeps the last N distinct queries (most-recent-first). When the user
// performs a new search (on input, after debounce), the query is pushed
// to the top of the list. Duplicates are de-duped (re-querying an
// existing term bumps it to the top, doesn't add a second entry).
//
// Used by /search page to show a "Pencarian Terakhir" (Recent Searches)
// chip row when the input is empty — quick re-run previous searches
// without retyping.

const STORAGE_KEY = "nobar:search-history";
const MAX_ENTRIES = 12;

function isClient(): boolean {
  return typeof window !== "undefined" && typeof localStorage !== "undefined";
}

function read(): string[] {
  if (!isClient()) return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((q) => typeof q === "string" && q.trim().length > 0);
  } catch {
    return [];
  }
}

function write(entries: string[]): void {
  if (!isClient()) return;
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(entries.slice(0, MAX_ENTRIES))
    );
  } catch {
    // Quota errors — silently ignore.
  }
}

/** Add a query to history. No-op for empty/whitespace. De-dupes + bumps to top. */
export function addSearchHistory(query: string): void {
  const trimmed = query.trim();
  if (!trimmed) return;
  const entries = read();
  // Remove any existing identical entry (case-insensitive) so re-querying
  // bumps rather than duplicates.
  const filtered = entries.filter(
    (e) => e.toLowerCase() !== trimmed.toLowerCase()
  );
  filtered.unshift(trimmed);
  write(filtered);
}

/** Get the recent-search list (most-recent-first). */
export function getSearchHistory(limit: number = MAX_ENTRIES): string[] {
  return read().slice(0, limit);
}

/** Remove a single entry by value (case-insensitive). */
export function removeSearchHistory(query: string): void {
  if (!isClient()) return;
  const lower = query.toLowerCase();
  const filtered = read().filter((e) => e.toLowerCase() !== lower);
  write(filtered);
}

/** Clear all search history. */
export function clearSearchHistory(): void {
  if (!isClient()) return;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {}
}

export { STORAGE_KEY, MAX_ENTRIES };
