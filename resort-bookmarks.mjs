// Bookmarked resorts, kept in this browser like the bookmarked cameras. Each one opens its slope map.
const KEY = 'resortBookmarks';
export const BOOKMARKS_CHANGED = 'resortbookmarkschange';

export function resortBookmarks() {
  try {
    const ids = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : [];
  } catch { return []; }
}

export function toggleResortBookmark(id) {
  const ids = resortBookmarks();
  const next = ids.includes(id) ? ids.filter(other => other !== id) : [...ids, id];
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* Storage can be unavailable. */ }
  dispatchEvent(new Event(BOOKMARKS_CHANGED));
  return next.includes(id);
}
