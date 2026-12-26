// A draft's longer texts: the description its publisher writes, by hand or with an agent, and a
// skill's own file, with the lines a check or a review is about marked in it.

import { useEffect, useRef, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import {
  LISTING_ABOUT_CHARS,
  type MarketProblem,
  type VersionFinding,
} from '@shared/market-publish'
import { Markdown } from '@renderer/features/session/markdown'
import { MarketButton, Shelf } from './market-ui'
import type { PublishMode } from './publish-page'
import { splitFront } from './publish-words'

function Read({ text }: { text: string }) {
  return (
    <div className="mkt-md">
      <Markdown markdown={text} className="markdown-compact" hardBreaks={false} />
    </div>
  )
}

/** The description of a draft: read as others will, and written where it stands. */
export function DescriptionShelf({
  mode,
  text,
  editing,
  locked,
  tag,
  note,
  written,
  rewriting,
  after,
  onOpen,
  onChange,
  onDone,
  onAgain,
  onAdopt,
  onEditWritten,
}: {
  mode: PublishMode
  text: string
  editing: boolean
  /** Its text is another language's or the repository's, so it is not written here. */
  locked: boolean
  /** Where the text came from. */
  tag?: ReactNode
  /** What to know about the language it is in. */
  note?: ReactNode
  /** What an agent wrote and nobody took over yet. */
  written: string | null
  rewriting: boolean
  after?: ReactNode
  onOpen: () => void
  onChange: (text: string) => void
  onDone: () => void
  /** What to do with a text an agent wrote, where one can. */
  onAgain?: () => void
  onAdopt?: () => void
  onEditWritten?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const field = useRef<HTMLTextAreaElement>(null)
  const writes = editing && mode === 'edit' && !locked && written === null
  useEffect(() => {
    if (writes) field.current?.focus()
  }, [writes])
  if (written === null && !writes && text.trim() === '') return null
  return (
    <Shelf title={t('publishPage.block.readme')} note={note} end={mode === 'edit' ? tag : null}>
      {written !== null ? (
        <>
          <div className="mkt-written">
            <span>{t('publishPage.readme.notAdopted')}</span>
            <MarketButton look="quiet" busy={rewriting} onClick={onAgain}>
              {t('publishPage.readme.again')}
            </MarketButton>
            <MarketButton onClick={onEditWritten}>{t('publishPage.readme.edit')}</MarketButton>
            <MarketButton look="main" onClick={onAdopt}>
              {t('publishPage.readme.adopt')}
            </MarketButton>
          </div>
          <Read text={written} />
        </>
      ) : writes ? (
        <div className="mkt-inplace mkt-inplace--long">
          <textarea
            ref={field}
            data-edit=""
            rows={8}
            maxLength={LISTING_ABOUT_CHARS}
            value={text}
            aria-label={t('publishPage.block.readme')}
            onChange={(event) => onChange(event.target.value)}
          />
          <div className="mkt-inplace__foot">
            <span>{t('publishPage.readme.hint')}</span>
            <span>
              {text.length} / {LISTING_ABOUT_CHARS}
            </span>
            <MarketButton look="main" onClick={onDone}>
              {t('publishPage.confirm')}
            </MarketButton>
          </div>
        </div>
      ) : mode === 'edit' && !locked ? (
        <div
          data-edit=""
          role="button"
          tabIndex={0}
          aria-label={t('publishPage.block.readme')}
          onClick={(event) => {
            // A link in the text still opens.
            if (!(event.target as HTMLElement).closest('a')) onOpen()
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            onOpen()
          }}
        >
          <Read text={text} />
        </div>
      ) : (
        <Read text={text} />
      )}
      {after}
    </Shelf>
  )
}

/** Whether a line of the settings is what a check or a review is about. */
function isAbout(line: string, said: readonly string[], excerpts: readonly string[]): boolean {
  const trimmed = line.trim()
  if (trimmed === '') return false
  if (excerpts.some((excerpt) => excerpt.includes(trimmed) || trimmed.includes(excerpt)))
    return true
  // A setting's own name, as reasons quote it; a short one is a word like any other.
  const key = /^([A-Za-z][\w-]{5,}):/.exec(trimmed)?.[1]
  return key !== undefined && key !== 'description' && said.some((text) => text.includes(key))
}

/**
 * A skill's file as others see it. Its settings show only while something in them has to change,
 * with those lines marked.
 */
export function SkillFileShelf({
  text,
  reason,
  problems,
  findings,
}: {
  text: string
  reason: string | null
  problems: readonly MarketProblem[]
  findings: readonly VersionFinding[]
}) {
  const { front, body } = splitFront(text)
  const said = [
    ...(reason ? [reason] : []),
    ...problems.flatMap((problem) => [problem.message, problem.text ?? '']),
  ].filter(Boolean)
  const excerpts = findings.flatMap(({ excerpt }) => (excerpt?.trim() ? [excerpt.trim()] : []))
  const marked = front.map((line) => isAbout(line, said, excerpts))
  if (body === '' && !marked.includes(true)) return null
  return (
    <Shelf title="SKILL.md">
      {marked.includes(true) && (
        <pre className="mkt-code" data-selectable="">
          {front.map((line, index) => (
            <span key={index}>
              {marked[index] ? <mark data-ok="false">{line}</mark> : line}
              {index < front.length - 1 && '\n'}
            </span>
          ))}
        </pre>
      )}
      <Read text={body} />
    </Shelf>
  )
}
