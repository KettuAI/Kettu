// DevEco Code ships no icon of its own (its web page carries OpenCode's), so its mark is the "D" of
// the wordmark its terminal draws: https://www.npmjs.com/package/@deveco/deveco-code (MIT).
const DEVECO =
  'M0 1.25h8v0.75h-8zM0 3.25h9v0.75h-9zM0 5.25h3v0.75h-3zM7 5.25h3v0.75h-3zM0 7h3v1h-3zM7 7h3v1h-3zM0 9h3v1h-3zM7 9h3v1h-3zM0 10.75h3v1.25h-3zM7 10.75h3v1.25h-3zM0 12.5h9v1.5h-9zM0 14.5h8v1.5h-8z'

export const viewBox = '-5 -2 20 20'

/** The mark in `currentColor`, in light and dark. */
export function Body() {
  return <path fill="currentColor" d={DEVECO} />
}
