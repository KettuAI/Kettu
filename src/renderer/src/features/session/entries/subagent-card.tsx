import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { AlertCircleIcon, ArrowRight01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { useMessageScroller } from '@renderer/components/ui/message-scroller'
import { RingSpinner } from '@renderer/components/ui/spinner'
import { namedModelLine } from '@renderer/features/agents/model-origins'
import { useModelLine } from '@renderer/features/agents/model-line'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { press } from '@renderer/features/theme-components/press'
import { Themed } from '@renderer/features/theme-components/themed'
import { PartBoundary } from '@renderer/components/part-boundary'
import { SessionMenuItems } from '@renderer/features/sidebar/session-menu-lazy'
import { runSessionMenuAccelerator } from '@renderer/features/sidebar/session-menu-model'
import { useRenaming } from '@renderer/features/sidebar/use-renaming'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { duration, tokens } from '@renderer/lib/format'
import { isMac } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { hydrateSessionSummary } from '@renderer/stores/archived-sessions'
import { hostOfSession, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { openSession } from '@renderer/stores/view'
import { useRevealRequest, useRevealScroll } from '../reveal-subagent'
import { useSubagentNames } from '../subagent/model'
import { useLoadSubagent, useProgressOf, useSubagentDigest } from '../subagent/progress'
import { SubagentRanText } from '../subagent/ran'
import { useEntry, useEntryAnimation } from '../use-thread'
import type { EntryProps } from './basic'

// How long a block brought into view stays marked.
const HIGHLIGHT_MS = 1600

/** What each state is called. */
const SAID = {
  waiting: 'status.needsApproval',
  failed: 'status.failed',
  running: 'status.running',
  stopped: 'status.cancelled',
  done: 'status.done',
  pending: null,
} as const

/** A sub-agent's progress in its parent's thread, opening its detail page. */
export const SubagentCard = memo(function SubagentCard({ sessionId, entryId }: EntryProps) {
  const entry = useEntry(sessionId, entryId, 'subagent')
  const animation = useEntryAnimation(sessionId, entryId)
  const child = useSessionsStore((s) => (entry ? s.byId[entry.sessionId] : undefined))
  const parentHost = useSessionsStore((s) =>
    s.byId[sessionId] ? hostOfSession(s.byId[sessionId]) : null,
  )
  const childId = entry?.sessionId ?? null
  useEffect(() => {
    if (!childId || child) return
    void hydrateSessionSummary(childId, parentHost)
  }, [childId, child, parentHost])
  if (!entry) return null
  return (
    <SubagentBlock
      entryId={entryId}
      parentId={sessionId}
      childId={entry.sessionId}
      child={child}
      className={animation}
    />
  )
})

function SubagentBlock({
  entryId,
  parentId,
  childId,
  child,
  className,
}: {
  entryId: string
  parentId: string
  childId: string
  child: SessionSummary | undefined
  className?: string
}) {
  const { t } = useTranslation('session')
  const themed = useThemeComponent('thread.subagent')
  // Both: the ref is current at once for a reveal, and the state lets the observer follow the
  // root, a new element once the context menu wraps it.
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [root, setRoot] = useState<HTMLDivElement | null>(null)
  const attachRoot = useCallback((element: HTMLDivElement | null) => {
    rootRef.current = element
    setRoot(element)
  }, [])
  const header = useRef<HTMLButtonElement>(null)
  const waiting = !!child && (child.permissionCount > 0 || child.attention === 'permission')
  const visible = useInView(root)
  useLoadSubagent(child, visible)
  const digest = useSubagentDigest(childId)
  const progress = useProgressOf(child, digest)
  const tokenUnit = useTokenUnit()
  const thinkingTokens = useThreadsStore(
    (s) => s.replicas[childId]?.state?.session.thinkingTokens ?? 0,
  )
  const names = useSubagentNames(child?.parentId ?? parentId, digest?.ran)
  const line = useModelLine()
  // A theme's own button is in the root, without Kettu's.
  const rename = useRenaming(
    () =>
      header.current ??
      rootRef.current?.querySelector<HTMLElement>('[data-kc-action="open"]') ??
      null,
  )

  const { scrollToMessage } = useMessageScroller()
  const [highlight, setHighlight] = useState(0)
  const [menuMounted, setMenuMounted] = useState(false)
  const reveal = useRevealRequest(entryId)
  useRevealScroll(
    reveal,
    () => rootRef.current,
    (behavior) => scrollToMessage(entryId, { align: 'center', behavior }),
    () => setHighlight((n) => n + 1),
  )
  useEffect(() => {
    if (!highlight) return
    const timer = setTimeout(() => setHighlight(0), HIGHLIGHT_MS)
    return () => clearTimeout(timer)
  }, [highlight])

  const { running } = progress
  const failed = !!child && (child.attention === 'error' || child.status === 'failed')
  const cancelled = !running && !failed && digest?.stopReason === 'cancelled'
  const separator = t('summary.separator')
  const stats = waiting
    ? t('status.needsApproval')
    : [
        cancelled ? t('status.cancelled') : null,
        progress.tools === null ? null : t('subagent.tools', { count: progress.tools }),
        progress.elapsedMs === null ? null : duration(progress.elapsedMs),
        running && thinkingTokens > 0
          ? t('subagent.thinking', {
              count: thinkingTokens,
              tokens: tokens(thinkingTokens, tokenUnit),
            })
          : null,
      ]
        .filter(Boolean)
        .join(separator)
  const meta = [names.label, stats].filter(Boolean).join(separator)

  const state = waiting
    ? 'waiting'
    : failed
      ? 'failed'
      : running
        ? 'running'
        : cancelled
          ? 'stopped'
          : child
            ? 'done'
            : 'pending'

  // Its place stays while the sub-agent's session is not known yet.
  const mark = (size: number) =>
    child ? (
      <AgentMark agent={child.agentId} size={size} hostId={hostOfSession(child)} />
    ) : (
      <span aria-hidden className="shrink-0" style={{ width: size, height: size }} />
    )
  const open = () => child && openSession(child.id, child.projectPath)
  const name = child ? sessionTitle(child) : t('subagent.fallbackTitle')
  const own = (
    <div
      ref={attachRoot}
      data-kettu-slot="subagent-result"
      data-state={state}
      data-waiting={waiting || undefined}
      className={cn('ks-subagent', className)}
    >
      <Button
        ref={header}
        variant="ghost"
        disabled={!child}
        onClick={open}
        className="ks-subagent__head active:not-aria-[haspopup]:scale-100 focus-visible:ring-inset"
      >
        {mark(16)}
        <span className="ks-subagent__name">{name}</span>
        <span className="ks-subagent__desc">{child?.description}</span>
        {meta && (
          <span className="ks-subagent__meta tabular-nums">
            <SubagentRanText names={names} />
            {stats && (
              <span className="ks-subagent__stats">
                {names.model && separator}
                <span className="ks-subagent__said">{stats}</span>
              </span>
            )}
          </span>
        )}
        <span className="grid w-4 shrink-0 place-items-center">
          {waiting ? (
            <span
              role="img"
              data-kettu-slot="status-dot"
              data-status="waiting"
              aria-label={t('status.needsApproval')}
              className="size-[calc(var(--status-dot-size)+2px)] rounded-(--status-dot-radius) bg-(--status-dot-waiting) shadow-[0_0_0_var(--status-dot-halo)_var(--attention-halo)]"
            />
          ) : failed ? (
            <HugeiconsIcon
              icon={AlertCircleIcon}
              strokeWidth={1.9}
              role="img"
              aria-label={t('status.failed')}
              className="size-3.5 text-(--subagent-failed)"
            />
          ) : running ? (
            <RingSpinner data-running-mark aria-label={t('status.running')} className="size-3" />
          ) : child && !cancelled ? (
            <HugeiconsIcon
              icon={Tick02Icon}
              strokeWidth={1.9}
              role="img"
              aria-label={t('status.done')}
              className="size-3 text-(--subagent-done)"
            />
          ) : null}
        </span>
        <HugeiconsIcon
          icon={ArrowRight01Icon}
          strokeWidth={1.9}
          aria-hidden
          className="ks-subagent__chevron size-4 shrink-0"
        />
      </Button>
      {highlight > 0 && (
        <span
          key={highlight}
          aria-hidden
          className="pointer-events-none absolute inset-0 animate-out rounded-[inherit] ring-[1.5px] ring-focus ring-inset fade-out fill-mode-forwards delay-(--duration-slower) animation-duration-(--duration-slower)"
        />
      )}
    </div>
  )
  const said = SAID[state] && t(SAID[state])
  const block = themed ? (
    <Themed
      of={themed}
      data={{
        state,
        ...(said ? { said } : {}),
        name,
        ...(child?.description ? { about: child.description } : {}),
        ...(names.model
          ? { model: namedModelLine(line, { origin: names.origin, name: names.model }) }
          : {}),
        ...(names.effort && !line.hidden.includes('effort') ? { effort: names.effort } : {}),
        ...(progress.tools === null ? {} : { tools: progress.tools }),
        ...(progress.elapsedMs === null ? {} : { seconds: Math.floor(progress.elapsedMs / 1000) }),
        meta,
      }}
      actions={{
        open: child
          ? press({
              label: [name, waiting ? null : said, child.description, meta]
                .filter(Boolean)
                .join(', '),
              onPress: () => void open(),
            })
          : null,
      }}
      parts={{ agent: (size = 16) => mark(size) }}
      root={{
        ...(child ? { render: <ContextMenuTrigger className="select-auto" /> } : {}),
        ref: attachRoot,
        'data-kettu-slot': 'subagent-result',
        'data-state': state,
        className: cn(className, highlight > 0 && 'kettu-marked'),
      }}
      fallback={own}
    />
  ) : (
    own
  )

  if (!child) return block
  return (
    <ContextMenu
      onOpenChange={(open) => {
        if (open) setMenuMounted(true)
      }}
      onOpenChangeComplete={(open) => {
        rename.menu.onOpenChangeComplete(open)
        if (!open) setMenuMounted(false)
      }}
    >
      {themed ? block : <ContextMenuTrigger render={block} className="select-auto" />}
      {menuMounted && (
        <ContextMenuContent
          finalFocus={rename.menu.finalFocus}
          onKeyDown={(event) => runSessionMenuAccelerator(event, isMac)}
        >
          {/* A sub-agent's menu has no Delete: it goes when its parent goes. */}
          <PartBoundary>
            <SessionMenuItems
              summary={child}
              onNewSubSession={rename.menu.onLeave}
              onDelete={() => {}}
            />
          </PartBoundary>
        </ContextMenuContent>
      )}
    </ContextMenu>
  )
}

/** Whether the element is in its scroller's view, or within a screen's reach of it. */
function useInView(element: HTMLElement | null): boolean {
  const [inView, setInView] = useState(false)
  useEffect(() => {
    if (!element) return
    const observer = new IntersectionObserver(
      (entries) => setInView(entries.at(-1)?.isIntersecting ?? false),
      {
        root: element.closest('[data-slot="message-scroller-viewport"]'),
        rootMargin: '50% 0px',
      },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [element])
  return inView
}
