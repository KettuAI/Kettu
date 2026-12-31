import { Fragment, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { classifyReplyProjectRef } from '@shared/reply-file-link'
import { FileLink } from '@renderer/features/files/file-link'
import {
  FileRefPendingEffect,
  FileRefsSnapshotContext,
  UNPROVIDED_FILE_REFS,
} from '@renderer/features/files/file-refs'
import { rootFileDisplayPath } from '@renderer/features/files/multi-root'
import { isShellResizing, observeShellResize } from '@renderer/features/shell/shell-resize'
import { findChips, type Chip, type ChipContext } from '../composer/chips'
import { BlockCopy, BlockSpacer } from '../markdown/block-frame'
import { fenceFileName, fenceLanguage } from '../markdown/code-meta'
import { splitUserMessageSegments, type UserMessageSegment } from './sent-text-segments'

const QUOTE_CLAMP_LINES = 4
// Short single-paragraph quotes cannot wrap past 4 lines even in narrow bubbles, so skip observing.
const QUOTE_MEASURE_CHARS = 48

const quoteOverflowListeners = new Map<Element, (overflows: boolean) => void>()
const deferredQuoteTargets = new Set<HTMLElement>()
let sharedQuoteObserver: ResizeObserver | null = null
let stopQuoteResizeWatch: (() => void) | null = null

function flushQuoteTarget(target: HTMLElement): void {
  const listener = quoteOverflowListeners.get(target)
  if (!listener || !target.isConnected) return
  listener(target.scrollHeight > target.clientHeight + 2)
}

function observeQuoteOverflow(el: HTMLElement, onChange: (overflows: boolean) => void): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {}
  quoteOverflowListeners.set(el, onChange)
  sharedQuoteObserver ??= new ResizeObserver((entries) => {
    if (isShellResizing()) {
      for (const entry of entries) {
        deferredQuoteTargets.add(entry.target as HTMLElement)
      }
      stopQuoteResizeWatch ??= observeShellResize(null, (resizing) => {
        if (resizing) return
        stopQuoteResizeWatch?.()
        stopQuoteResizeWatch = null
        if (deferredQuoteTargets.size === 0) return
        const batch = [...deferredQuoteTargets]
        deferredQuoteTargets.clear()
        for (const target of batch) flushQuoteTarget(target)
      })
      return
    }
    for (const entry of entries) {
      flushQuoteTarget(entry.target as HTMLElement)
    }
  })
  sharedQuoteObserver.observe(el)
  return () => {
    sharedQuoteObserver?.unobserve(el)
    quoteOverflowListeners.delete(el)
    deferredQuoteTargets.delete(el)
    if (quoteOverflowListeners.size === 0 && sharedQuoteObserver) {
      sharedQuoteObserver.disconnect()
      sharedQuoteObserver = null
      stopQuoteResizeWatch?.()
      stopQuoteResizeWatch = null
    }
  }
}

function countNewlines(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') count++
  }
  return count
}

function VerbatimChips({
  text,
  atStart,
  context,
  renderChip,
}: {
  text: string
  atStart: boolean
  context: ChipContext
  renderChip: (chip: Chip, raw: string) => ReactNode
}) {
  const chips = useMemo(
    () => findChips(text, atStart ? context : { ...context, commands: [] }),
    [text, atStart, context],
  )
  if (chips.length === 0) {
    return <div className="min-w-0 whitespace-pre-wrap wrap-anywhere">{text}</div>
  }
  const nodes: ReactNode[] = []
  let cursor = 0
  for (let i = 0; i < chips.length; i++) {
    const chip = chips[i]!
    if (chip.from > cursor) {
      nodes.push(<Fragment key={`t:${cursor}`}>{text.slice(cursor, chip.from)}</Fragment>)
    }
    const raw = text.slice(chip.from, chip.to)
    nodes.push(<Fragment key={`c:${chip.from}:${i}`}>{renderChip(chip, raw)}</Fragment>)
    cursor = chip.to
  }
  if (cursor < text.length) {
    nodes.push(<Fragment key={`t:${cursor}`}>{text.slice(cursor)}</Fragment>)
  }
  return <div className="min-w-0 whitespace-pre-wrap wrap-anywhere">{nodes}</div>
}

function SentFileSource({
  raw,
  path,
  line,
  endLine,
  excerpt,
}: Extract<UserMessageSegment, { kind: 'file' }>) {
  const snapshot = useContext(FileRefsSnapshotContext)
  const fallback = <div className="whitespace-pre-wrap wrap-anywhere">{raw}</div>
  if (snapshot === UNPROVIDED_FILE_REFS || !snapshot.projectPath) return fallback

  // File quotes store literal paths, not URLs. Only accept a unique indexed workspace match.
  const matches = []
  const pending = []
  for (const root of snapshot.roots) {
    const prefix = rootFileDisplayPath(root, '', snapshot.projectPath)
    if (!path.startsWith(prefix)) continue
    const relative = path.slice(prefix.length)
    const match = classifyReplyProjectRef(
      { path: relative, line, absolute: false, explicitRelative: false, trailingSlash: false },
      snapshot.byProject[root],
      snapshot.folderReads[root],
      false,
      false,
      snapshot.platformForRoot(root),
      snapshot.linkChecks[root],
    )
    if (match?.kind === 'file') {
      matches.push({
        projectPath: snapshot.projectPath,
        ...(root !== snapshot.projectPath && { root }),
        path: match.path,
        line,
        endLine,
      })
    } else if (!snapshot.byProject[root]) pending.push(root)
  }
  if (pending.length > 0) {
    return (
      <>
        <FileRefPendingEffect unindexedInlineRoots={pending.join('\0')} pendingLinkChecks="" />
        {fallback}
      </>
    )
  }
  const file = matches.length === 1 ? matches[0] : null
  if (!file) return fallback
  return (
    <div className="min-w-0">
      <FileLink file={file} excerpt={excerpt} />
    </div>
  )
}

function UserCodeBlock({ language, meta, code }: { language: string; meta: string; code: string }) {
  const { t } = useTranslation('session')
  const lang = fenceLanguage(language)
  const file = fenceFileName(language, meta || undefined)
  return (
    <div className="ks-user-code" data-user-code="">
      <div className="ks-user-code__header select-none">
        {file && (
          <span className="block-frame-name" title={file}>
            {file}
          </span>
        )}
        {lang && <span className="block-frame-lang">{lang}</span>}
        <BlockSpacer />
        <BlockCopy text={code} label={t('block.copy')} />
      </div>
      <pre className="ks-user-code__pre">
        <code>{code}</code>
      </pre>
    </div>
  )
}

function UserQuoteBlock({ text }: { text: string }) {
  const { t } = useTranslation('session')
  const textRef = useRef<HTMLDivElement>(null)
  const guaranteedOverflow = useMemo(() => countNewlines(text) >= QUOTE_CLAMP_LINES, [text])
  const mayOverflow = guaranteedOverflow || text.length > QUOTE_MEASURE_CHARS
  const [expanded, setExpanded] = useState(false)
  const [measuredOverflow, setMeasuredOverflow] = useState(false)
  const [seenText, setSeenText] = useState(text)
  if (text !== seenText) {
    setSeenText(text)
    setExpanded(false)
    setMeasuredOverflow(false)
  }

  useEffect(() => {
    if (!mayOverflow || guaranteedOverflow || expanded) return
    const el = textRef.current
    if (!el) return
    return observeQuoteOverflow(el, setMeasuredOverflow)
  }, [mayOverflow, guaranteedOverflow, expanded, text])

  const overflows = guaranteedOverflow || (mayOverflow && measuredOverflow)
  const clamped = mayOverflow && !expanded
  const showToggle = overflows || expanded

  return (
    <blockquote className="ks-user-quote" data-user-quote="">
      <div className="ks-user-quote__body">
        <div ref={textRef} className="ks-user-quote__text" data-clamped={clamped ? '' : undefined}>
          {text}
        </div>
      </div>
      {showToggle && (
        <button
          type="button"
          aria-expanded={expanded}
          className="ks-user-quote__toggle"
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? t('clamp.less') : t('clamp.more')}
        </button>
      )}
    </blockquote>
  )
}

/**
 * Renders a sent user message synchronously without running the Markdown pipeline: plain text is
 * preserved verbatim with Kettu chips (`/command`, `/skill`, `@mentions`, and links), explicit
 * fenced code blocks become monospace code cards, and standalone `> ` quote blocks render as quiet
 * left-ruled quote blocks.
 */
export function SentText({
  text,
  context,
  renderChip,
}: {
  text: string
  context: ChipContext
  renderChip: (chip: Chip, raw: string) => ReactNode
}) {
  const segments = useMemo(() => splitUserMessageSegments(text), [text])
  if (segments.length === 0) return null
  if (segments.length === 1 && segments[0]!.kind === 'text') {
    return (
      <div className="ks-user-text">
        <VerbatimChips
          text={segments[0]!.text}
          atStart={segments[0]!.offset === 0}
          context={context}
          renderChip={renderChip}
        />
      </div>
    )
  }
  return (
    <div className="ks-user-text ks-user-text--blocks">
      {segments.map((segment, index) => {
        if (segment.kind === 'file') {
          return <SentFileSource key={`f:${segment.offset}`} {...segment} />
        }
        if (segment.kind === 'text') {
          return (
            <VerbatimChips
              key={`s:${index}:${segment.offset}`}
              text={segment.text}
              atStart={segment.offset === 0}
              context={context}
              renderChip={renderChip}
            />
          )
        }
        if (segment.kind === 'quote') {
          return <UserQuoteBlock key={`q:${index}:${segment.offset}`} text={segment.text} />
        }
        return (
          <UserCodeBlock
            key={`c:${index}:${segment.offset}`}
            language={segment.language}
            meta={segment.meta}
            code={segment.code}
          />
        )
      })}
    </div>
  )
}
