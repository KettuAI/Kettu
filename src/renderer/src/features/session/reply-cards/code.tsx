import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { languageFromFilePath } from '@shared/code-language'
import type { ReplyCard } from '@shared/reply-cards'
import { previewTokenStyle, type PreviewToken } from '@renderer/features/files/file-hover-highlight'
import { useDark } from '@renderer/hooks/use-dark'
import { fenceLanguage } from '../markdown/code-meta'
import { createCodePlugin } from '../markdown/code-plugin'
import { codeThemeInput, useCodeThemes } from '../markdown/code-themes'
import { useCard } from './card-context'
import { px } from './measure'
import { CardText, WaitRows } from './parts'
import { readCode } from './read-code'
import { DataTable } from './table'

function useTokens(code: string, language: string): PreviewToken[][] | null {
  const themes = useCodeThemes()
  const [found, setFound] = useState<{ code: string; tokens: PreviewToken[][] } | null>(null)
  useEffect(() => {
    if (language === '' || language === 'text' || code === '') return
    let current = true
    const pair: [ReturnType<typeof codeThemeInput>, ReturnType<typeof codeThemeInput>] = [
      codeThemeInput(themes.light),
      codeThemeInput(themes.dark),
    ]
    const plugin = createCodePlugin({ themes: pair })
    const take = ({ tokens }: { tokens: unknown }) => {
      if (current) setFound({ code, tokens: tokens as PreviewToken[][] })
    }
    const ready = plugin.highlight(
      {
        code,
        language: language as Parameters<typeof plugin.highlight>[0]['language'],
        themes: pair,
      },
      take,
    )
    if (ready) take(ready)
    return () => {
      current = false
    }
  }, [code, language, themes])
  return found?.code === code ? found.tokens : null
}

const NOTES_WIDTH = 236

/** A few lines of code, and beside the marked ones what each is for. */
export function Code({ card }: { card: ReplyCard }) {
  const { width, scale } = useCard()
  const dark = useDark()
  const { lines, notes } = useMemo(() => readCode(card), [card])
  const language =
    fenceLanguage(card.set.lang ?? card.set.language ?? '') ||
    (card.set.file ? languageFromFilePath(card.set.file) : '')
  const tokens = useTokens(lines.map(({ text }) => text).join('\n'), language)
  const [at, setAt] = useState<number | null>(null)
  const beside = width > 620 && notes.length > 0
  const gutter = Math.max(34, String(Math.max(1, lines.length)).length * 8 + 20)
  const box = useRef<HTMLDivElement>(null)
  const [tops, setTops] = useState<{ at: number[]; height: number }>({ at: [], height: 0 })
  // Each note stands beside its line, or right under the note before when that one is long.
  useLayoutEffect(() => {
    const root = box.current
    if (!root || !beside) return
    const place = () => {
      let next = 0
      const placed = [...root.querySelectorAll<HTMLLIElement>('.rc-code-notes > li')].map(
        (item) => {
          const line = root.querySelector<HTMLElement>(`.rc-code-line[data-mark='${item.value}']`)
          const top = Math.max(next, (line?.offsetTop ?? 0) + 1)
          next = top + item.offsetHeight + 10
          return top
        },
      )
      setTops((old) =>
        old.height === next &&
        old.at.length === placed.length &&
        old.at.every((v, i) => v === placed[i])
          ? old
          : { at: placed, height: next },
      )
    }
    place()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(place)
    for (const el of root.querySelectorAll('.rc-code-lines, .rc-code-notes > li')) {
      observer.observe(el)
    }
    return () => observer.disconnect()
  }, [beside, lines, notes, tokens, width, scale])
  const point = (mark: number | undefined) =>
    mark === undefined
      ? undefined
      : {
          'data-at': at === mark || undefined,
          onPointerEnter: () => setAt(mark),
          onPointerLeave: () => setAt(null),
        }
  return (
    <div
      ref={box}
      className="rc-code"
      data-beside={beside || undefined}
      data-pointed={at !== null || undefined}
      style={
        {
          '--rc-notes': px(NOTES_WIDTH),
          '--rc-name': px(gutter),
          minHeight: beside ? `${tops.height}px` : undefined,
        } as CSSProperties
      }
    >
      <div className="rc-code-lines" data-selectable="">
        {lines.map(({ text, mark }, i) => (
          <div key={i} className="rc-code-line" data-mark={mark} {...point(mark)}>
            <span aria-hidden>{i + 1}</span>
            <code>
              {tokens?.[i]
                ? tokens[i].map((token, k) => (
                    <span key={k} style={previewTokenStyle(token, dark)}>
                      {token.content}
                    </span>
                  ))
                : text || ' '}
            </code>
            {mark !== undefined && <em>{mark}</em>}
          </div>
        ))}
      </div>
      {notes.length > 0 && (
        <ol className="rc-code-notes">
          {notes.map(({ mark, text }, i) => (
            <li
              key={i}
              value={mark}
              style={beside ? { top: `${tops.at[i] ?? 0}px` } : undefined}
              {...point(mark)}
            >
              <em>{mark}</em>
              <span>
                <CardText>{text}</CardText>
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

/** Static code block used when reply cards are off, with any notes table kept below it. */
export function PlainCode({ card }: { card: ReplyCard }) {
  const raw = (card.raw ?? '').replace(/^\n+|\s+$/g, '')
  const lines = raw === '' ? [] : raw.split('\n')
  const hasTable = card.head !== null && card.rows.length > 0
  const gutter = Math.max(34, String(Math.max(1, lines.length)).length * 8 + 20)
  return (
    <>
      {lines.length > 0 ? (
        <div
          className="rc-code"
          style={
            {
              '--rc-name': px(gutter),
              marginBottom: hasTable ? px(14) : undefined,
            } as CSSProperties
          }
        >
          <div className="rc-code-lines" data-selectable="">
            {lines.map((line, i) => (
              <div key={i} className="rc-code-line">
                <span aria-hidden>{i + 1}</span>
                <code>{line || ' '}</code>
              </div>
            ))}
          </div>
        </div>
      ) : !card.done ? (
        <WaitRows count={3} height={24} />
      ) : null}
      {hasTable && <DataTable card={card} plain />}
    </>
  )
}
