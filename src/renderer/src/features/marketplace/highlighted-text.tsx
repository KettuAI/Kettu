// The words searched for, marked where they stand in a name or a line.

import { splitHighlightSegments } from './discover-model'

/** Highlights case-insensitive occurrences of `query` in `text` without altering casing. */
export function HighlightedText({ text, query }: { text: string; query?: string }) {
  if (!query?.trim()) return <>{text}</>
  return (
    <>
      {splitHighlightSegments(text, query).map((part, index) =>
        part.match ? (
          <mark key={index} className="mx-mark">
            {part.text}
          </mark>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </>
  )
}
