// Presentation state only: the Worker owns reaction deduplication and the
// authoritative count; localStorage just remembers which hearts to fill in.
const VOTED_KEY = 'capstoneShowcase.voted';

function safeLocalStorage() {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readVotedSet() {
  const ls = safeLocalStorage();
  if (!ls) return new Set();
  try {
    const raw = ls.getItem(VOTED_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

export function writeVotedSet(set) {
  const ls = safeLocalStorage();
  if (!ls) return;
  try {
    ls.setItem(VOTED_KEY, JSON.stringify(Array.from(set)));
  } catch {
    /* ignore quota */
  }
}
