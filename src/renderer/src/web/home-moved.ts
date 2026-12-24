// Says across a reload that the page opens with another home. The app reads it as it starts, in the
// desktop app too, so nothing here may need what only a web build defines.

/** Set as the page loads again with another home, until the app has read it. */
const MOVED_KEY = 'kettu.homeMoved'

export function noteHomeMoved(): void {
  try {
    sessionStorage.setItem(MOVED_KEY, '1')
  } catch {
    // The sidebar then stays narrowed to the page's own computer, the new one.
  }
}

/** Whether the page's own computer changed since the app last asked, which it asks once. */
export function takeHomeMoved(): boolean {
  try {
    const moved = sessionStorage.getItem(MOVED_KEY) !== null
    sessionStorage.removeItem(MOVED_KEY)
    return moved
  } catch {
    return false
  }
}
