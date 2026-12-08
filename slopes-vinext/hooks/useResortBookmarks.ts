"use client";

import { useEffect, useState } from "react";
import { BOOKMARKS_CHANGED, resortBookmarks, toggleResortBookmark } from "../../resort-bookmarks.mjs";

// Read after mounting, since the prerendered page has no storage.
export function useResortBookmarks() {
  const [bookmarks, setBookmarks] = useState<string[]>([]);
  useEffect(() => {
    const update = () => setBookmarks(resortBookmarks());
    update();
    addEventListener(BOOKMARKS_CHANGED, update);
    return () => removeEventListener(BOOKMARKS_CHANGED, update);
  }, []);
  return { bookmarks, toggle: toggleResortBookmark };
}
