import { memo, type ComponentProps } from 'react'
import type { Components, ExtraProps } from 'streamdown'
import { Markdown } from '@renderer/features/session/markdown'

// A closed message is a few lines cut at any height, so what would be a frame with a header and
// buttons is only its text there, and nothing in it is a stop for the Tab key.
const PREVIEW: Components = {
  a: ({ children }: ComponentProps<'a'> & ExtraProps) => (
    <span className="ksw-note__link">{children}</span>
  ),
  code: ({ children }: ComponentProps<'code'> & ExtraProps) => (
    <code className="ksw-note__code">{children}</code>
  ),
  inlineCode: ({ children }: ComponentProps<'code'> & ExtraProps) => (
    <code data-streamdown="inline-code">{children}</code>
  ),
  table: ({ children }: ComponentProps<'table'> & ExtraProps) => (
    <table className="ksw-note__table">{children}</table>
  ),
  img: ({ alt }: ComponentProps<'img'> & ExtraProps) => <span>{alt}</span>,
  hr: () => null,
}

/** What a message of the board says: its first lines while it is closed, all of it once open. */
export const BoardText = memo(function BoardText({ text, open }: { text: string; open: boolean }) {
  return (
    <Markdown
      markdown={text}
      className={open ? 'markdown-compact ksw-note' : 'markdown-compact ksw-note ksw-note--closed'}
      components={open ? undefined : PREVIEW}
    />
  )
})
