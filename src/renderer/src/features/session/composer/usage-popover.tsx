import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  MoreHorizontalIcon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentAccount, ContextList, PlanLimit } from '@shared/agent-host'
import { takesKettuAutoCompact } from '@shared/auto-compact'
import { contextKey, type ContextDefinitionEstimate, type ContextReport } from '@shared/context'
import { changedCount, type McpRunState, type SessionMcpServer } from '@shared/mcp-insight'
import { McpToolChangesTag } from '@renderer/features/marketplace/mcp-tool-changes-tag'
import { cacheHitShare } from '@shared/model-requests'
import {
  FORK_SUGGESTION_CONTEXT_LIMIT,
  shouldShowSuggestionContextSkipNote,
} from '@shared/prompt-suggestions'
import type { AgentId, SessionUsage } from '@shared/thread'
import { Button } from '@renderer/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import { AgentColorDot, AgentMark } from '@renderer/components/agents/agent-mark'
import { useAgentDot } from '@renderer/components/agents/use-agent-dot'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { WaveFill } from '@renderer/components/wave-fill'
import { joinPlanTier } from '@renderer/features/account/model'
import {
  barSegments,
  breakdownView,
  contextSummary,
  formatPartShare,
  showContextEstimates,
} from '@renderer/features/session/composer/context-bar'
import { PANEL } from '@renderer/features/session/entries/helpers'
import { UsageAtLimitFooter } from './usage-at-limit'
import { planResetShort } from '@renderer/features/sidebar/plan-usage'
import { useLimitView } from '@renderer/hooks/use-limit-view'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import {
  clockTime,
  exactCount,
  fullTime,
  limitLabel,
  money,
  planAmount,
  tokens,
  windowLabel,
} from '@renderer/lib/format'
import { errorMessage, host, sessionHost } from '@renderer/lib/host'
import { shownPercent, type LimitView } from '@renderer/lib/plan-limit'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { rowGlide } from '@renderer/lib/row-glide'
import { prefersReducedMotion, useSettingsStore } from '@renderer/stores/settings'
import { useThreadsStore } from '@renderer/stores/threads'
import { loadContext } from '@renderer/stores/usage'
import { openMarketplace, openUsage, toggleSidePane } from '@renderer/stores/view'
import { itemKey } from '@renderer/features/marketplace/model'
import { ItemTile } from '@renderer/features/marketplace/tiles'
import { contextTone, METER, useContextEstimates, useContextRead } from './context-reading'
import { NamedModelMark } from './model-mark'
import { LimitsPart } from '@renderer/features/usage/limits-part'
import { agentName } from '@renderer/stores/agents'
import { REQUESTS_ICON } from '@renderer/features/requests/icon'
import { readsModelRequests } from '@renderer/features/requests/support'
import { BackgroundDots, TurnDots } from '@renderer/features/session/turn-dots'
import { useSessionView } from '@renderer/features/session/use-thread'
import { Glyph } from '@renderer/features/shell/glyph'
import {
  groupPlanLimits,
  isPlanLimitStale,
  planWaveTier,
  type PlanLimitGroup,
  type PlanLimitItem,
} from './plan-limit-groups'

const glideServers = rowGlide('.kettu-ctx__mcp-row', ':has(.kettu-ctx__mcp-more[data-popup-open])')

export interface ContextPopoverBodyProps {
  sessionId: string
  agentId: AgentId
  limitAgentId?: AgentId | null
  externalSourceKey?: string | null
  agentName?: string
  idle: boolean
  closed: boolean
  reports: boolean
  direct: boolean
  live: boolean
  estimates?: boolean
  shown: SessionUsage | null
  read: ContextReport | undefined
  pushed: ContextReport | undefined
  model: string | null
  effort?: string | null
  subagent?: boolean
  subscribed: boolean
  limits: PlanLimit[]
  holding: PlanLimit[]
  account: AgentAccount | null
  sidePanelAvailable: boolean
  onClose: () => void
  onReview: (server: SessionMcpServer) => void
}

export function ContextPopoverBody({
  sessionId,
  agentId,
  limitAgentId,
  externalSourceKey,
  agentName,
  idle,
  closed,
  reports,
  direct,
  live,
  estimates,
  shown,
  read,
  pushed,
  model,
  effort,
  subagent,
  subscribed,
  limits,
  holding,
  account,
  sidePanelAvailable,
  onClose,
  onReview,
}: ContextPopoverBodyProps) {
  const { t } = useTranslation('composer')
  return (
    <div className="kettu-ctx">
      {shown && (
        <ContextPart
          key={`${sessionId}/${agentId}`}
          sessionId={sessionId}
          agentId={agentId}
          agentName={agentName}
          usage={shown}
          idle={idle}
          closed={closed}
          reports={reports}
          live={live}
          estimates={estimates}
          report={read}
          managed={pushed !== undefined && direct}
          model={model}
          effort={effort}
          subagent={subagent}
        />
      )}
      <UsageLines sessionId={sessionId} usage={shown} />
      <McpServersPart
        sessionId={sessionId}
        idle={idle}
        onLeave={onClose}
        review={(server) => {
          onClose()
          onReview(server)
        }}
      />
      {readsModelRequests(agentId) && sidePanelAvailable && (
        <button
          type="button"
          className="kettu-ctx__link"
          onClick={() => {
            onClose()
            toggleSidePane(sessionId, 'requests', true)
          }}
        >
          <span className="kettu-ctx__link-name">
            <Glyph icon={REQUESTS_ICON} size={14} />
            {t('usage.everyRequest')}
          </span>
          <Glyph icon={ArrowRight01Icon} size={13} />
        </button>
      )}
      {subscribed && limits.length > 0 && (
        <PlanLimits
          agentId={limitAgentId === undefined ? agentId : limitAgentId}
          limits={limits}
          holding={holding}
          account={account}
          footer={
            !subagent &&
            !externalSourceKey && (
              <UsageAtLimitFooter sessionId={sessionId} agentId={agentId} onLeave={onClose} />
            )
          }
          onOpen={() => {
            onClose()
            openUsage()
          }}
        />
      )}
      {(!subscribed || limits.length === 0) && !subagent && !externalSourceKey && (
        <UsageAtLimitFooter sessionId={sessionId} agentId={agentId} standalone onLeave={onClose} />
      )}
    </div>
  )
}

const NO_NAMES: string[] = []

/** Project server tool changes that are held back until reviewed in this popover. */
function heldChanges(server: SessionMcpServer) {
  return server.project && server.changes?.guard === 'hold' && changedCount(server.changes) > 0
    ? server.changes
    : null
}

/** Highest-severity attention tone across active session servers, or null when all are healthy. */
function mcpAttentionTone(servers: readonly SessionMcpServer[] | null): 'error' | 'warn' | null {
  if (!servers) return null
  let warn = false
  for (const server of servers) {
    if (server.off) continue
    if (server.state.state === 'error') return 'error'
    if (server.state.state === 'needs-sign-in' || heldChanges(server) !== null) {
      warn = true
    }
  }
  return warn ? 'warn' : null
}

/**
 * The library servers the session's agent was handed, collapsed by default into a single compact
 * header row so per-session controls stay available without bloating the context popover. Library
 * change notices remain visible outside the collapsed list.
 */
function McpServersPart({
  sessionId,
  idle,
  onLeave,
  review,
}: {
  sessionId: string
  idle: boolean
  onLeave: () => void
  review: (server: SessionMcpServer) => void
}) {
  const { t } = useTranslation('composer')
  const changed = useThreadsStore(
    (s) => s.replicas[sessionId]?.state?.session.mcpChanged ?? NO_NAMES,
  )
  const [servers, setServers] = useState<SessionMcpServer[] | null>(null)
  const [applying, setApplying] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const listId = useId()
  const activeSession = useRef(sessionId)
  useEffect(() => {
    activeSession.current = sessionId
    return () => {
      activeSession.current = ''
    }
  }, [sessionId])
  const read = useCallback(() => {
    const target = sessionId
    host('sessions.mcpServers', { sessionId: target })
      .then((next) => {
        if (activeSession.current === target) setServers(next)
      })
      .catch(() => {
        if (activeSession.current === target) setServers([])
      })
  }, [sessionId])
  useEffect(read, [read])
  const act = (server: SessionMcpServer, action: 'reconnect' | 'off' | 'on') => {
    host('sessions.mcpServer', { sessionId, serverId: server.serverId, action })
      .catch((error: unknown) =>
        toast(
          t('usage.mcp.actionFailed', { name: server.title, error: errorMessage(error) }),
          undefined,
          { tone: 'warning' },
        ),
      )
      .finally(read)
  }
  const page = (server: SessionMcpServer | null) => {
    onLeave()
    const hostId = sessionHost(sessionId)
    openMarketplace(
      server
        ? { item: itemKey({ kind: 'mcp', id: server.serverId }), tab: 'installed', hostId }
        : { tab: 'installed', subtab: 'mcp', hostId },
    )
  }
  if (changed.length === 0 && (servers === null || servers.length === 0)) return null
  const hasServers = servers !== null && servers.length > 0
  const attention = hasServers ? mcpAttentionTone(servers) : null
  const use = () => {
    const target = sessionId
    setApplying(true)
    host('sessions.applyMcp', { sessionId: target })
      .catch((error: unknown) =>
        toast(t('usage.mcp.applyFailed', { error: errorMessage(error) }), undefined, {
          tone: 'warning',
        }),
      )
      .finally(() => {
        if (activeSession.current === target) setApplying(false)
      })
  }
  return (
    <section className="kettu-ctx__mcp">
      <div className="kettu-ctx__mcp-head">
        {hasServers ? (
          <button
            type="button"
            className="kettu-ctx__mcp-toggle"
            aria-expanded={expanded}
            aria-controls={listId}
            onClick={() => setExpanded((isOpen) => !isOpen)}
          >
            <span className="kettu-ctx__title">{t('usage.mcp.title')}</span>
            <span className="kettu-ctx__mcp-count tabular">{servers.length}</span>
            {!expanded && attention && (
              <span className="kettu-ctx__mcp-dot" data-tone={attention} aria-hidden />
            )}
            <Glyph
              icon={ArrowDown01Icon}
              size={12}
              className={cn('kettu-ctx__mcp-chevron', expanded && 'rotate-180')}
            />
          </button>
        ) : (
          <span className="kettu-ctx__title">{t('usage.mcp.title')}</span>
        )}
        <button type="button" className="kettu-ctx__mcp-manage" onClick={() => page(null)}>
          <span>{t('usage.mcp.manage')}</span>
          <Glyph icon={ArrowRight01Icon} size={11} />
        </button>
      </div>
      {hasServers && (
        <Collapsible open={expanded} className="kettu-ctx__mcp-panel">
          <CollapsibleContent className="kettu-ctx__collapse">
            <div className="kettu-ctx__collapse-inner">
              <ul ref={glideServers} id={listId} className="kettu-ctx__mcp-list">
                {servers.map((server) => (
                  <McpServerRow
                    key={server.serverId}
                    server={server}
                    act={(action) => act(server, action)}
                    open={() => page(server)}
                    review={() => review(server)}
                  />
                ))}
              </ul>
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}
      {changed.length > 0 && (
        <div className="kettu-ctx__mcp-notice" role="status">
          <span>
            {t('usage.mcp.changed', { names: changed.join(', '), count: changed.length })}
          </span>
          <button
            type="button"
            className="kettu-ctx__mcp-use"
            disabled={applying || !idle}
            title={idle ? undefined : t('usage.mcp.afterTurn')}
            onClick={use}
          >
            {applying && <BackgroundDots className="size-3 text-current" />}
            {t('usage.mcp.useNow')}
          </button>
        </div>
      )}
    </section>
  )
}

/** A server's state in a few words, the reason itself for one that failed. */
function mcpStateText(
  state: McpRunState,
  t: ReturnType<typeof useTranslation<'composer'>>['t'],
): string {
  switch (state.state) {
    case 'running':
      return t('usage.mcp.state.running')
    case 'idle':
      return t('usage.mcp.state.idle')
    case 'starting':
      return t('usage.mcp.state.starting')
    case 'needs-sign-in':
      return t('usage.mcp.state.signIn')
    case 'by-agent':
      return t('usage.mcp.state.byAgent')
    case 'error':
      return state.reason
  }
}

function McpServerRow({
  server,
  act,
  open,
  review,
}: {
  server: SessionMcpServer
  act: (action: 'reconnect' | 'off' | 'on') => void
  open: () => void
  review: () => void
}) {
  const { t } = useTranslation('composer')
  const tokenUnit = useTokenUnit()
  const { state } = server
  // A server of the folder has no server page, so its held changes are reviewed from here.
  const held = heldChanges(server)
  const facts = server.off
    ? t('usage.mcp.offHere')
    : [
        mcpStateText(state, t),
        server.tools !== null ? t('usage.mcp.tools', { count: server.tools }) : null,
      ]
        .filter(Boolean)
        .join(' · ')
  const tone = server.off
    ? 'off'
    : state.state === 'error'
      ? 'error'
      : state.state === 'needs-sign-in'
        ? 'warn'
        : state.state === 'running'
          ? 'on'
          : 'idle'
  const starting = !server.off && state.state === 'starting'
  const heavyTokens = server.tokens !== null && server.tokens >= 20_000
  const label = server.title || server.name
  const tooltip =
    server.title && server.title !== server.name ? `${server.title} (${server.name})` : label
  return (
    <li className="kettu-ctx__mcp-row" data-off={server.off ? '' : undefined}>
      <ItemTile
        size="compact"
        surface="neutral"
        subject={{
          kind: 'mcp',
          id: server.serverId,
          name: label,
          brand: null,
          site: server.site,
        }}
      />
      <span className="kettu-ctx__mcp-name">
        <span className="kettu-ctx__mcp-title" title={tooltip}>
          <span className="kettu-ctx__mcp-title-text">{label}</span>
          {server.project && (
            <span className="kettu-ctx__mcp-project">{t('usage.mcp.project')}</span>
          )}
        </span>
        {held ? (
          <span className="kettu-ctx__mcp-held" title={facts}>
            <McpToolChangesTag changes={held} />
          </span>
        ) : (
          <span className="kettu-ctx__mcp-facts" data-tone={tone} title={facts}>
            {starting ? (
              <TurnDots phase="working" className="size-2.5" />
            ) : (
              <span className="kettu-ctx__mcp-state-dot" data-tone={tone} aria-hidden />
            )}
            <span className="kettu-ctx__mcp-facts-text">{facts}</span>
          </span>
        )}
      </span>
      {!server.off && server.tokens !== null && (
        <span
          className="kettu-ctx__mcp-tokens"
          data-heavy={heavyTokens ? '' : undefined}
          title={t('usage.mcp.perTurn', { tokens: exactCount(server.tokens) })}
        >
          {t('usage.mcp.perTurnShort', { tokens: tokens(server.tokens, tokenUnit) })}
        </span>
      )}
      {server.off ? (
        <button type="button" className="kettu-ctx__mcp-act" onClick={() => act('on')}>
          {t('usage.mcp.turnOn')}
        </button>
      ) : held ? (
        <button type="button" className="kettu-ctx__mcp-act" data-tone="warn" onClick={review}>
          {t('usage.mcp.review')}
        </button>
      ) : state.state === 'needs-sign-in' && !server.project ? (
        <button type="button" className="kettu-ctx__mcp-act" onClick={open}>
          {t('usage.mcp.signIn')}
        </button>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                className="kettu-ctx__mcp-more"
                aria-label={t('usage.mcp.more', { name: label })}
              />
            }
          >
            <Glyph icon={MoreHorizontalIcon} size={14} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem disabled={!server.routed} onClick={() => act('reconnect')}>
              {t('usage.mcp.reconnect')}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!server.routed} onClick={() => act('off')}>
              {t('usage.mcp.turnOff')}
            </DropdownMenuItem>
            {!server.project && (
              <DropdownMenuItem onClick={open}>{t('usage.mcp.openPage')}</DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </li>
  )
}

const SKILLS = /^skills$/i
const MEMORY_FILES = /^memory files$/i
// What fits a list row of the context card beside its count.
const PATH_ROOM = 36

/** A long path cut in the middle, so its file's name stays whole: `~/.claude/pr...MEMORY.md`. */
function middlePath(path: string): string {
  if (path.length <= PATH_ROOM) return path
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
  const head = PATH_ROOM - name.length - 1
  return head > 0 ? `${path.slice(0, head)}…${name}` : path
}

/** A list's token count as the agent wrote it, such as "1.2k", as a number. */
function parseTokens(text: string): number {
  const match = /([\d.,]+)\s*([kKmM])?/.exec(text)
  if (!match) return 0
  const n = Number(match[1]!.replace(/,/g, ''))
  const unit = match[2]?.toLowerCase()
  return Number.isFinite(n) ? n * (unit === 'k' ? 1e3 : unit === 'm' ? 1e6 : 1) : 0
}

function ContextPart({
  sessionId,
  agentId,
  agentName,
  usage,
  idle,
  closed,
  reports,
  live,
  estimates,
  report,
  managed,
  model,
  effort,
  subagent,
}: {
  sessionId: string
  agentId: AgentId
  /** Target agent ID for refreshing plan limits during a pending switch; defaults to agentId, or null to skip. */
  limitAgentId?: AgentId | null
  /** Display name of the current agent, used in context estimate notes. */
  agentName?: string
  usage: SessionUsage
  idle: boolean
  closed: boolean
  reports: boolean
  live: boolean
  estimates?: boolean
  report: ContextReport | undefined
  managed: boolean
  model: string | null
  effort?: string | null
  subagent?: boolean
}) {
  const { t } = useTranslation('composer')
  const tokenUnit = useTokenUnit()
  const sessionView = useSessionView(sessionId)
  const localPromptSuggestions = useSettingsStore((s) => s.settings.general.promptSuggestions)
  const uid = useId()
  const detailsId = `${uid}-details`
  const [expanded, setExpanded] = useState(false)
  const [hot, setHot] = useState<string | null>(null)
  const [opened, setOpened] = useState<string | null>(null)
  // Kept here, so that a list stays open while the card shows something else for a moment.
  const [openLists, setOpenLists] = useState<readonly string[]>([])
  const listState = (id: string) => ({
    open: openLists.includes(id),
    onOpenChange: (open: boolean) =>
      setOpenLists((ids) => (open ? [...ids, id] : ids.filter((other) => other !== id))),
  })
  const pending = Boolean(usage.pending)
  const key = pending ? '' : contextKey(usage)
  const view = pending
    ? ({ kind: 'none' } as const)
    : breakdownView(report, key, { reports, idle, live })
  // Managed reports are refreshed by the host, independently of this popover's lifetime.
  const waiting = !pending && (!report || (!report.loading && report.key !== key))
  useContextRead(sessionId, key, !pending && reports && !managed && (idle || live) && waiting)
  const rows = view.kind === 'rows' ? view.rows : null
  const lists = view.kind === 'rows' ? (report?.breakdown?.lists ?? []) : []
  const busy = view.kind === 'rows' && view.dimmed
  const retry = () => loadContext(sessionId, key, true)
  const listOf = (name: string) => lists.find((l) => l.name.toLowerCase() === name.toLowerCase())
  const summary = contextSummary(
    pending ? { used: 0, size: usage.size, autoCompactWindow: usage.autoCompactWindow } : usage,
    rows,
  )
  const tone = pending ? 'low' : contextTone(summary.share)
  const segments = pending ? [] : barSegments(rows, summary.used, summary.cap)
  const breakdownRows = rows ? rows.filter((row) => row.part.kind !== 'free') : null
  const hotRow = breakdownRows?.find((row) => row.name === hot) ?? null
  const unlisted = lists.filter(
    (l) => !rows?.some((r) => r.name.toLowerCase() === l.name.toLowerCase()),
  )
  const showEstimates = !pending && showContextEstimates(estimates, view)
  const definitions = useContextEstimates(sessionId, closed, showEstimates && expanded)
  const hasBreakdownRows = Boolean(breakdownRows && breakdownRows.length > 0)
  const showStaleNote =
    !pending && view.kind === 'rows' && view.stale && Boolean(report?.error || (!live && !idle))
  const showSubagentNote = !pending && Boolean(subagent && view.kind === 'none')
  const showSuggestionSkippedNote = shouldShowSuggestionContextSkipNote({
    promptSuggestionsEnabled: sessionHost(sessionId) !== null || localPromptSuggestions,
    skippedReason: sessionView?.suggestionSkippedReason,
    contextUsed: usage.used,
    usagePending: pending,
  })
  const hasDetails =
    !pending &&
    (hasBreakdownRows ||
      showEstimates ||
      view.kind === 'loading' ||
      view.kind === 'error' ||
      view.kind === 'betweenTurns' ||
      unlisted.length > 0 ||
      showSubagentNote ||
      showStaleNote)
  const sized = summary.cap > 0
  const freeText = pending
    ? ''
    : !sized
      ? t('usage.window.unknown')
      : summary.level === 'full'
        ? summary.over > 0
          ? t('usage.window.over', { n: tokens(summary.over, tokenUnit) })
          : t('usage.window.full')
        : summary.level === 'warn'
          ? t('usage.window.left', { n: tokens(summary.free, tokenUnit) })
          : t('usage.window.free', { n: tokens(summary.free, tokenUnit) })
  const statusTone = !pending && summary.level !== 'ok' ? summary.level : undefined
  const statTitle = pending
    ? t('usage.contextPending')
    : [
        t('usage.context.tokens', {
          tokens: sized
            ? `${exactCount(summary.used)} / ${exactCount(summary.cap)}`
            : exactCount(summary.used),
        }),
        freeText,
        ...(summary.modelCap !== null
          ? [t('usage.context.autoCompactLimit', { size: exactCount(summary.modelCap) })]
          : []),
      ].join(' · ')
  const toggleDetails = () => {
    if (expanded) setHot(null)
    setExpanded((isOpen) => !isOpen)
  }
  return (
    <div className="kettu-ctx__section" onPointerLeave={() => setHot(null)}>
      <div
        aria-busy={busy}
        className="kettu-ctx__main"
        data-level={METER[tone]}
        data-busy={busy || undefined}
      >
        <div className="kettu-ctx__head">
          <span className="kettu-ctx__title">{t('usage.context.title')}</span>
          {model && (
            <span className="kettu-ctx__model" title={effort ? `${model} ${effort}` : model}>
              <span className="kettu-ctx__model-icon">
                <NamedModelMark name={model} agentId={agentId} size={12} />
              </span>
              <span>
                {model}
                {effort && <span className="kettu-ctx__effort">{effort}</span>}
              </span>
            </span>
          )}
        </div>

        <div
          className="kettu-ctx__bar"
          role="meter"
          aria-valuemin={0}
          aria-valuemax={pending || !sized ? undefined : summary.cap}
          aria-valuenow={pending || !sized ? undefined : Math.min(summary.used, summary.cap)}
          aria-valuetext={
            pending ? t('usage.contextPending') : sized ? undefined : t('usage.window.unknown')
          }
          aria-label={
            pending
              ? t('usage.contextPending')
              : !sized
                ? t('usage.context.title')
                : t('usage.window.used', {
                    used: tokens(summary.used, tokenUnit),
                    cap: tokens(summary.cap, tokenUnit),
                    percent: summary.percent,
                  })
          }
          data-hot={hotRow ? '' : undefined}
          onPointerLeave={() => setHot(null)}
        >
          {segments.map((segment) => (
            <span
              key={segment.key}
              className="kettu-ctx__seg"
              data-kind={segment.part.kind}
              data-color={segment.part.kind === 'source' ? segment.part.color : undefined}
              data-on={hot === segment.key ? '' : undefined}
              data-tiny={segment.widthPercent > 0 && segment.widthPercent < 1.5 ? '' : undefined}
              style={{ width: `${segment.widthPercent}%` }}
              onPointerEnter={(e) => {
                if (e.pointerType === 'mouse' && breakdownRows) setHot(segment.key)
              }}
            />
          ))}
        </div>

        <div className="kettu-ctx__metrics tabular">
          {hotRow ? (
            <span
              className="kettu-ctx__hover"
              title={`${hotRow.name} · ${t('usage.context.tokens', { tokens: exactCount(hotRow.tokens) })} (${formatPartShare(hotRow.tokens, summary.cap)})`}
            >
              <span
                className="kettu-ctx__swatch"
                data-kind={hotRow.part.kind}
                data-color={hotRow.part.kind === 'source' ? hotRow.part.color : undefined}
                aria-hidden
              />
              <span className="kettu-ctx__hover-name" dir="auto">
                {hotRow.name}
              </span>
              <span className="kettu-ctx__sep" aria-hidden>
                ·
              </span>
              <span className="kettu-ctx__hover-value">
                {tokens(hotRow.tokens, tokenUnit)} ({formatPartShare(hotRow.tokens, summary.cap)})
              </span>
            </span>
          ) : pending || !sized ? (
            <span className="kettu-ctx__stat" title={statTitle}>
              <strong className="kettu-ctx__percent">
                {pending ? '—' : tokens(summary.used, tokenUnit)}
              </strong>
              <span className="kettu-ctx__sep" aria-hidden>
                ·
              </span>
              <span className="kettu-ctx__counts">
                {!sized
                  ? t('usage.window.unknown')
                  : t('usage.window.of', { n: tokens(summary.cap, tokenUnit) })}
              </span>
            </span>
          ) : (
            <span className="kettu-ctx__stat" title={statTitle}>
              <strong className="kettu-ctx__percent">{summary.percent}%</strong>
              <span className="kettu-ctx__sep" aria-hidden>
                ·
              </span>
              <span className="kettu-ctx__counts">
                {tokens(summary.used, tokenUnit)} / {tokens(summary.cap, tokenUnit)}
              </span>
            </span>
          )}
          {hasDetails ? (
            <button
              type="button"
              className="kettu-ctx__details-toggle"
              aria-expanded={expanded}
              aria-controls={detailsId}
              onClick={toggleDetails}
            >
              <span>{t(expanded ? 'usage.context.hideDetails' : 'usage.context.details')}</span>
              <Glyph
                icon={ArrowDown01Icon}
                size={12}
                className={cn('kettu-ctx__details-chevron', expanded && 'rotate-180')}
              />
            </button>
          ) : pending || !sized ? null : (
            <span className="kettu-ctx__free" data-tone={statusTone} title={freeText}>
              {freeText}
            </span>
          )}
        </div>
        {pending && <p className="kettu-ctx__note">{t('usage.breakdown.pending')}</p>}
      </div>

      {summary.modelCap !== null && (
        <p
          className="kettu-ctx__note tabular"
          title={t('usage.context.tokens', { tokens: exactCount(summary.modelCap) })}
        >
          {t(
            summary.over > 0
              ? takesKettuAutoCompact(agentId) && !idle && !subagent
                ? 'usage.context.autoCompactBetweenTurns'
                : 'usage.context.autoCompactPassed'
              : 'usage.context.autoCompactLimit',
            { size: tokens(summary.modelCap, tokenUnit) },
          )}
        </p>
      )}

      {showSuggestionSkippedNote && (
        <p className="kettu-ctx__note">
          {t('usage.context.suggestionSkippedLimit', {
            limit: tokens(FORK_SUGGESTION_CONTEXT_LIMIT, tokenUnit),
          })}
        </p>
      )}

      <Collapsible open={hasDetails && expanded}>
        <CollapsibleContent
          id={detailsId}
          className="kettu-ctx__collapse kettu-ctx__details"
          data-busy={busy || undefined}
        >
          <div className="kettu-ctx__collapse-inner">
            {hasBreakdownRows && (
              <ul className="kettu-ctx__parts" onPointerLeave={() => setHot(null)}>
                {breakdownRows!.map((row) => {
                  const list = listOf(row.name)
                  const canOpen = Boolean(list)
                  const isOpen = opened === row.name
                  const isHot = hot === row.name
                  const paths = MEMORY_FILES.test(row.name)
                  // A skill's source is the agent's own key, such as `syncedSkills`; a plugin's skill
                  // already names its plugin.
                  const bare = SKILLS.test(row.name)
                  const rowContent = (
                    <>
                      <span
                        className="kettu-ctx__swatch"
                        data-kind={row.part.kind}
                        data-color={row.part.kind === 'source' ? row.part.color : undefined}
                        aria-hidden
                      />
                      <span className="kettu-ctx__part-label" title={row.name}>
                        <span className="truncate" dir="auto">
                          {row.name}
                        </span>
                        {canOpen && (
                          <Glyph
                            icon={ArrowDown01Icon}
                            size={11}
                            className={cn('kettu-ctx__part-chevron', isOpen && 'rotate-180')}
                          />
                        )}
                      </span>
                      <span className="kettu-ctx__part-share tabular">
                        {formatPartShare(row.tokens, summary.cap)}
                      </span>
                      <span
                        className="kettu-ctx__part-value tabular"
                        title={t('usage.context.tokens', { tokens: exactCount(row.tokens) })}
                      >
                        {tokens(row.tokens, tokenUnit)}
                      </span>
                    </>
                  )
                  return (
                    <li
                      key={row.name}
                      className="kettu-ctx__part"
                      data-on={isHot ? '' : undefined}
                      data-dim={hotRow && !isHot ? '' : undefined}
                      onPointerEnter={(e) => {
                        if (e.pointerType === 'mouse' && expanded) setHot(row.name)
                      }}
                    >
                      {canOpen ? (
                        <button
                          type="button"
                          className="kettu-ctx__part-row"
                          aria-expanded={isOpen}
                          aria-controls={`${uid}-${row.name}`}
                          onClick={() => setOpened(isOpen ? null : row.name)}
                          onFocus={() => setHot(row.name)}
                          onBlur={() => setHot(null)}
                        >
                          {rowContent}
                        </button>
                      ) : (
                        <div className="kettu-ctx__part-row">{rowContent}</div>
                      )}
                      {list && (
                        <Collapsible open={isOpen}>
                          <CollapsibleContent className="kettu-ctx__collapse">
                            <div className="kettu-ctx__collapse-inner">
                              <ul
                                id={`${uid}-${row.name}`}
                                className="kettu-ctx__part-items tabular"
                              >
                                {list.items.length === 0 ? (
                                  <li className="kettu-ctx__part-empty">
                                    {t('usage.window.nothing')}
                                  </li>
                                ) : (
                                  list.items.map((item, index) => {
                                    const itemLabel = paths
                                      ? middlePath(item.name)
                                      : item.detail && !bare
                                        ? `${item.name} · ${item.detail}`
                                        : item.name
                                    const parsed = parseTokens(item.tokens)
                                    return (
                                      <li key={index}>
                                        <span
                                          className="truncate"
                                          title={paths ? item.name : itemLabel}
                                          dir="auto"
                                        >
                                          {itemLabel}
                                        </span>
                                        <span
                                          title={
                                            parsed > 0
                                              ? t('usage.context.tokens', {
                                                  tokens: exactCount(parsed),
                                                })
                                              : undefined
                                          }
                                        >
                                          {parsed > 0 ? tokens(parsed, tokenUnit) : item.tokens}
                                        </span>
                                      </li>
                                    )
                                  })
                                )}
                              </ul>
                            </div>
                          </CollapsibleContent>
                        </Collapsible>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
            {/* A refresh in progress adds no line: the card opens upward, so a passing line jolts it. */}
            {showStaleNote && (
              <p className="kettu-ctx__note">
                {t(report?.error ? 'usage.breakdown.refreshFailed' : 'usage.breakdown.stale')}
              </p>
            )}
            {showSubagentNote && <p className="kettu-ctx__note">{t('usage.breakdown.subagent')}</p>}
            {view.kind === 'loading' && <BreakdownRows label={t('usage.breakdown.loading')} />}
            {view.kind === 'error' && (
              <div className="kettu-ctx__pad">
                <BreakdownError
                  message={t('usage.breakdown.error', { error: view.error })}
                  busy={report?.loading}
                  onRetry={retry}
                />
              </div>
            )}
            {view.kind === 'betweenTurns' && (
              <p className="kettu-ctx__note">{t('usage.breakdown.betweenTurns')}</p>
            )}
            {unlisted.length > 0 && (
              <div className="kettu-ctx__pad">
                {unlisted.map((list) => (
                  <ListPart key={list.name} list={list} {...listState(`list:${list.name}`)} />
                ))}
              </div>
            )}
            {showEstimates && (
              <ContextEstimatePart
                {...definitions}
                closed={closed}
                agentName={agentName}
                listState={listState}
              />
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}

const hitPercent = (share: number | null): string =>
  share === null ? '\u2014' : `${Math.round(share * 100)}%`

/**
 * The session's tokens and its latest request as two blocks of one shape: the name and total on a
 * line, then input, output and cache hit in the same three columns, so the figures line up.
 */
function UsageLines({ sessionId, usage }: { sessionId: string; usage: SessionUsage | null }) {
  const { t } = useTranslation('composer')
  const tokenUnit = useTokenUnit()
  const last = useSessionView(sessionId)?.lastRequest
  const totals = usage?.tokens ?? null
  const session = usage && (totals || usage.cost)
  if (!session && !last) return null
  const sessionInput = totals
    ? totals.input + (totals.cacheRead ?? 0) + (totals.cacheWrite ?? 0)
    : 0
  const sessionHit =
    totals && totals.cacheRead !== null && sessionInput > 0 ? totals.cacheRead / sessionInput : null
  const lastInput = last ? (last.input ?? 0) + (last.cacheRead ?? 0) + (last.cacheWrite ?? 0) : 0
  const lastHit = last ? cacheHitShare(last) : null
  const sessionBlock = session && (
    <UsageBlock
      label={t('usage.context.session')}
      total={[
        totals && t('usage.context.tokens', { tokens: tokens(totals.total, tokenUnit) }),
        usage.cost && `\u2248 ${money(usage.cost.amount, usage.cost.currency)}`,
      ]
        .filter(Boolean)
        .join(' \u00b7 ')}
      figures={
        totals && {
          input: tokens(sessionInput, tokenUnit),
          output: tokens(totals.output, tokenUnit),
          hit: sessionHit,
        }
      }
    />
  )
  return (
    <div className="kettu-ctx__usage">
      {sessionBlock && totals ? (
        <Tooltip>
          <TooltipTrigger render={sessionBlock} />
          <TooltipContent side="left" className="tabular">
            <dl className="grid grid-cols-[auto_auto] gap-x-4">
              <Total label={t('usage.context.input')} value={totals.input} />
              <Total label={t('usage.context.output')} value={totals.output} />
              <Total label={t('usage.context.reasoning')} value={totals.thought} />
              <Total label={t('usage.context.cacheRead')} value={totals.cacheRead} />
              <Total label={t('usage.context.cacheWrite')} value={totals.cacheWrite} />
            </dl>
          </TooltipContent>
        </Tooltip>
      ) : (
        sessionBlock
      )}
      {last && (
        <UsageBlock
          label={t('usage.lastRequest.title')}
          title={clockTime(last.at)}
          total={
            last.output === null
              ? t('usage.lastRequest.running')
              : t('usage.context.tokens', { tokens: tokens(lastInput + last.output, tokenUnit) })
          }
          figures={{
            input: tokens(lastInput, tokenUnit),
            output: last.output === null ? '\u2026' : tokens(last.output, tokenUnit),
            hit: lastHit,
          }}
        />
      )}
    </div>
  )
}

function UsageBlock({
  label,
  total,
  title,
  figures,
  ...trigger
}: {
  label: string
  total: string
  title?: string
  figures: { input: string; output: string; hit: number | null } | null
}) {
  const { t } = useTranslation('composer')
  return (
    // The rest are a tooltip trigger's props, when the block opens one.
    <div {...trigger} className="kettu-ctx__block" title={title}>
      <div className="kettu-ctx__block-head">
        <span>{label}</span>
        <span className="tabular">{total}</span>
      </div>
      {figures && (
        <dl className="kettu-ctx__figures tabular">
          <div>
            <dt>{t('usage.context.input')}</dt>
            <dd>{figures.input}</dd>
          </div>
          <div>
            <dt>{t('usage.context.output')}</dt>
            <dd>{figures.output}</dd>
          </div>
          <div>
            <dt>{t('usage.context.cacheHit')}</dt>
            <dd>{hitPercent(figures.hit)}</dd>
          </div>
        </dl>
      )}
    </div>
  )
}

function Total({ label, value }: { label: string; value: number | null }) {
  const tokenUnit = useTokenUnit()
  if (value === null) return null
  return (
    <>
      <dt className="opacity-70">{label}</dt>
      <dd className="text-right" title={exactCount(value)}>
        {tokens(value, tokenUnit)}
      </dd>
    </>
  )
}

/** Builds a compact, non-redundant window label from an item's group display mode. */
function itemLabel(item: PlanLimitItem): string {
  if (item.labelMode === 'scope' && item.parts.scope) return item.parts.scope
  if (item.labelMode === 'window' && item.parts.kind) {
    return windowLabel({ kind: item.parts.kind, count: item.parts.count, scope: null })
  }
  return limitLabel(item.limit)
}

/** Duration of the level transition, ms, shared by the wave and percentage readout. */
const WAVE_TRANSITION_MS = 320

const PLAN_VIEWS: readonly LimitView[] = ['left', 'used']

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect

/** Whether reduced motion is active via app setting, OS preference, or active theme. */
function isReducedMotion(): boolean {
  return prefersReducedMotion()
}

function easeOutQuint(t: number): number {
  return 1 - (1 - t) ** 5
}

function formatLimitPercent(value: number | null): string {
  return value === null ? '\u2014' : `${value}%`
}

/**
 * Displays a plan limit percentage and eases the readout in step with the wave fill when
 * toggling between Left and Used. Updates the text node directly during the short rAF ease to
 * avoid per-frame React re-renders, and snaps immediately under reduced motion.
 */
function AnimatedPercent({ value }: { value: number | null }) {
  const ref = useRef<HTMLSpanElement | null>(null)
  const displayedRef = useRef<number | null>(value)

  useIsomorphicLayoutEffect(() => {
    const el = ref.current
    const from = displayedRef.current
    if (
      !el ||
      value === null ||
      from === null ||
      from === value ||
      isReducedMotion() ||
      typeof requestAnimationFrame !== 'function'
    ) {
      displayedRef.current = value
      if (el) el.textContent = formatLimitPercent(value)
      return
    }

    const delta = value - from
    // Keep the prior readout before paint so the number eases instead of snapping on frame 1.
    el.textContent = formatLimitPercent(from)
    let frame = 0
    let start: number | null = null
    let inSchedule = false

    const step = (now: number) => {
      if (start === null) start = now
      const progress = Math.min(1, (now - start) / WAVE_TRANSITION_MS)
      const next = progress >= 1 ? value : Math.round(from + delta * easeOutQuint(progress))
      if (next !== displayedRef.current) {
        displayedRef.current = next
        el.textContent = formatLimitPercent(next)
      }
      if (progress < 1) {
        // Guard against synchronous rAF stubs that never advance timestamps.
        if (inSchedule) {
          displayedRef.current = value
          el.textContent = formatLimitPercent(value)
          return
        }
        inSchedule = true
        frame = requestAnimationFrame(step)
        inSchedule = false
      }
    }

    inSchedule = true
    frame = requestAnimationFrame(step)
    inSchedule = false
    return () => cancelAnimationFrame(frame)
  }, [value])

  return (
    <span ref={ref} className="kettu-limit__value tabular">
      {formatLimitPercent(value)}
    </span>
  )
}

/**
 * Grouped plan-limit wave cards: aggregates windows by model group/provider in a two-column
 * layout shared by the context popover (PlanLimits) and the sidebar account hover card (PlanPart).
 */
function PlanLimitGroups({
  limits,
  holding,
}: {
  limits: PlanLimit[]
  /** Active session model's limiting windows; marks and pins the matching group first when set. */
  holding?: PlanLimit[]
}) {
  const { t } = useTranslation(['composer', 'common', 'usage'])
  const now = useNow()
  const view = useLimitView()
  const groups = groupPlanLimits(limits, holding)
  if (groups.length === 0) return null

  const headingOf = (group: PlanLimitGroup): string | null => {
    if (group.kind === 'solo') return null
    if (group.kind === 'group') return group.title
    if (group.kind === 'all') return t('usage.limits.allModels')
    if (group.windowKind === 'seven_day') return t('usage.limits.modelWeekly')
    if (group.windowKind) {
      return t('usage.limits.modelWindow', {
        window: windowLabel({ kind: group.windowKind, count: null, scope: null }),
      })
    }
    return null
  }

  return (
    <div className="kettu-plan-groups">
      {groups.map((group) => {
        const heading = headingOf(group)
        const modelsTip = group.models.length > 0 ? group.models.join(' · ') : null
        const single = group.items.length === 1
        // Precompute reset times and extra amounts per group so cards share a uniform height; use compact layout when none have metadata.
        const prepared = group.items.map((item) => {
          const { limit } = item
          const stale = isPlanLimitStale(limit, now)
          const reset =
            !stale && limit.resetsAt !== null ? planResetShort(limit.resetsAt, now) : null
          const unit =
            limit.amount?.unit === 'credits'
              ? t('usage:limits.units.credits')
              : limit.amount?.unit === 'requests'
                ? t('usage:limits.units.premiumRequests')
                : limit.amount?.unit
          const amountText = limit.amount
            ? planAmount(
                limit.amount.used,
                limit.amount.total,
                limit.amount.unit,
                unit ?? limit.amount.unit,
              )
            : null
          return { item, stale, reset, amountText }
        })
        const groupHasMeta = prepared.some(({ reset, amountText }) => Boolean(reset || amountText))

        return (
          <div
            key={group.id}
            className="kettu-plan-group"
            data-current={group.current ? '' : undefined}
            data-solo={group.kind === 'solo' ? '' : undefined}
          >
            {heading && (
              <div className="kettu-plan-group__head">
                <span className="kettu-plan-group__name" title={heading}>
                  {group.current && <span className="kettu-plan-group__dot" aria-hidden />}
                  <span>{heading}</span>
                </span>
                {group.current ? (
                  modelsTip ? (
                    <Tooltip>
                      <TooltipTrigger render={<span className="kettu-plan-group__badge" />}>
                        {t('usage.limits.current')}
                      </TooltipTrigger>
                      <TooltipContent>{modelsTip}</TooltipContent>
                    </Tooltip>
                  ) : (
                    <span className="kettu-plan-group__badge">{t('usage.limits.current')}</span>
                  )
                ) : (
                  modelsTip && (
                    <Tooltip>
                      <TooltipTrigger render={<span className="kettu-plan-group__models" />}>
                        {t('usage.limits.models', { count: group.models.length })}
                      </TooltipTrigger>
                      <TooltipContent>{modelsTip}</TooltipContent>
                    </Tooltip>
                  )
                )}
              </div>
            )}
            <div className="kettu-plan-group__grid" data-single={single ? '' : undefined}>
              {prepared.map(({ item, stale, reset, amountText }, index) => {
                const { limit } = item
                const used =
                  limit.usedPercent === null ? null : stale ? 0 : Math.round(limit.usedPercent)
                const shown = used === null ? null : shownPercent(used, view)
                const fill = shown === null ? 0 : Math.min(100, Math.max(0, shown))
                const tier = planWaveTier(limit, now)
                const isFullWidth =
                  single || (index === prepared.length - 1 && prepared.length % 2 === 1)
                return (
                  <div
                    key={limit.window}
                    className="kettu-limit"
                    role="meter"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={fill}
                    aria-label={t(view === 'left' ? 'usage.limits.left' : 'usage.limits.used', {
                      limit: limitLabel(limit),
                    })}
                    data-tier={tier}
                    data-compact={!groupHasMeta ? '' : undefined}
                    data-zero={fill === 0 ? '' : undefined}
                    data-full={fill >= 99 ? '' : undefined}
                  >
                    <WaveFill percent={fill} width={isFullWidth ? 280 : 150} />
                    <div className="kettu-limit__row">
                      <span className="kettu-limit__label" title={limitLabel(limit)}>
                        {itemLabel(item)}
                      </span>
                      <AnimatedPercent value={shown} />
                    </div>
                    {groupHasMeta && (
                      <div className="kettu-limit__meta">
                        <span className="kettu-limit__reset tabular">
                          {reset && limit.resetsAt !== null ? (
                            <Tooltip>
                              <TooltipTrigger render={<span className="kettu-limit__reset" />}>
                                <Glyph icon={RefreshIcon} size={10} />
                                <span>{reset}</span>
                              </TooltipTrigger>
                              <TooltipContent>
                                {t('usage.limits.resets', { time: fullTime(limit.resetsAt) })}
                              </TooltipContent>
                            </Tooltip>
                          ) : (
                            '\u00a0'
                          )}
                        </span>
                        {amountText && (
                          <span className="kettu-limit__amount tabular" title={amountText}>
                            {amountText}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )
      })}
    </div>
  )
}

/** Compact two-state segmented toggle between Left and Used beside a Plan limits heading. */
function PlanViewToggle() {
  const { t } = useTranslation('common')
  const view = useLimitView()
  const buttons = useRef<Array<HTMLButtonElement | null>>([])

  const select = (next: LimitView) => {
    if (next === view) return
    void useSettingsStore.getState().update({ usage: { limits: next } })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (index + 1) % PLAN_VIEWS.length
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (index - 1 + PLAN_VIEWS.length) % PLAN_VIEWS.length
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = PLAN_VIEWS.length - 1
    }
    if (nextIndex === null) return
    event.preventDefault()
    select(PLAN_VIEWS[nextIndex]!)
    buttons.current[nextIndex]?.focus()
  }

  return (
    <span
      role="radiogroup"
      aria-label={t('planView.label')}
      className="kettu-ctx__plan-view"
      data-view={view}
    >
      <span className="kettu-ctx__plan-thumb" aria-hidden />
      {PLAN_VIEWS.map((option, index) => {
        const active = view === option
        return (
          <button
            key={option}
            ref={(el) => {
              buttons.current[index] = el
            }}
            type="button"
            role="radio"
            aria-checked={active}
            data-active={active ? '' : undefined}
            data-view={option}
            tabIndex={active ? 0 : -1}
            className="kettu-ctx__plan-opt"
            onClick={() => select(option)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            {t(option === 'left' ? 'planView.left' : 'planView.used')}
          </button>
        )
      })}
    </span>
  )
}

/** Plan limits section at the bottom of the context popover: title, Left/Used toggle, tier chip, and wave cards. */
function PlanLimits({
  agentId,
  limits,
  holding,
  account,
  footer,
  onOpen,
}: {
  agentId?: AgentId | null
  limits: PlanLimit[]
  holding: PlanLimit[]
  account: AgentAccount | null
  footer?: ReactNode
  onOpen: () => void
}) {
  const { t } = useTranslation('composer')
  const agentDot = useAgentDot(agentId ?? null, undefined)
  if (limits.length === 0) return null
  const plan = account?.label ? joinPlanTier(account.label, account.tier) : null
  return (
    <LimitsPart
      place="composer"
      name={agentId ? agentName(agentId) : (account?.label ?? '')}
      agent={agentId}
      plan={plan}
      limits={limits}
      holding={holding}
      mark={agentId && <AgentMark agent={agentId} size={16} />}
      view={<PlanViewToggle />}
      onOpen={onOpen}
      root={<div />}
    >
      <div className="kettu-ctx__plan">
        <div className="kettu-ctx__plan-head">
          <span className="kettu-ctx__plan-title">
            {agentDot && <AgentColorDot color={agentDot} size={6} />}
            <span className="whitespace-nowrap">{t('usage.limits.title')}</span>
            <PlanViewToggle />
          </span>
          {plan && (
            <span className="kettu-ctx__tier" title={plan}>
              {plan}
            </span>
          )}
        </div>
        <PlanLimitGroups limits={limits} holding={holding} />
        {footer}
      </div>
    </LimitsPart>
  )
}

/** The skeleton rows while no breakdown is here, and the failure with its Retry at the end. */
function BreakdownRows({ label }: { label: string }) {
  return (
    <div aria-label={label} className="kettu-ctx__pad flex flex-col">
      {[4 / 5, 3 / 5, 2 / 3].map((width) => (
        <div key={width} className="flex h-5 items-center">
          <Skeleton className="h-2.5" style={{ width: `${width * 100}%` }} />
        </div>
      ))}
    </div>
  )
}

function BreakdownError({
  message,
  busy,
  onRetry,
}: {
  message: string
  busy?: boolean
  onRetry: () => void
}) {
  const { t } = useTranslation('common')
  return (
    <div className="flex items-start gap-2 text-small text-tertiary">
      <p className="min-w-0 flex-1">{message}</p>
      <Button variant="outline" size="xs" disabled={busy} onClick={onRetry} className="shrink-0">
        {t('actions.retry')}
      </Button>
    </div>
  )
}

interface ListState {
  open: boolean
  onOpenChange: (open: boolean) => void
}

function ListPart({ list, ...state }: { list: ContextList } & ListState) {
  const empty = list.items.length === 0
  return (
    <Collapsible {...state}>
      <CollapsibleTrigger
        disabled={empty}
        className="group/list -mx-2 flex h-6 w-[calc(100%+1rem)] items-center gap-1.5 rounded-md px-2 text-secondary outline-none transition-colors duration-(--duration-fast) enabled:hover:bg-hover focus-visible:bg-hover focus-ring"
      >
        <Glyph
          icon={ArrowRight01Icon}
          size={12}
          className={cn(
            'shrink-0 text-tertiary transition-transform duration-(--duration-fast) group-data-panel-open/list:rotate-90 motion-reduce:transition-none',
            empty && 'invisible',
          )}
        />
        <span className="min-w-0 flex-1 truncate text-left">{list.name}</span>
        <span className="text-tertiary tabular">{list.items.length}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className={PANEL}>
        <ul className="mb-1 grid max-h-40 grid-cols-[1fr_auto] gap-x-3 gap-y-0.5 overflow-y-auto pl-4.25 text-small tabular">
          {list.items.map((item, index) => (
            <li key={index} className="contents">
              <span className="truncate" title={item.detail ?? item.name}>
                {item.name}
                {item.detail && <span className="text-tertiary"> · {item.detail}</span>}
              </span>
              <span className="text-right text-tertiary">{item.tokens}</span>
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  )
}

/**
 * What the agent can load, sized by estimate: a section of its own under the measured context,
 * since these sizes are of everything available and no part of the total above.
 */
function ContextEstimatePart({
  reading,
  retry,
  closed,
  agentName,
  listState,
}: ReturnType<typeof useContextEstimates> & {
  closed: boolean
  agentName?: string
  listState: (id: string) => ListState
}) {
  const { t } = useTranslation('composer')
  const estimates = reading && 'estimates' in reading ? reading.estimates : null
  const disconnected = closed || (reading !== null && 'estimates' in reading && !estimates)
  const failed = !disconnected && reading !== null && !estimates?.skills && !estimates?.mcpServers
  return (
    <section className="kettu-ctx__defs" aria-label={t('usage.estimates.title')}>
      <div className="kettu-ctx__defs-head">
        <span>{t('usage.estimates.title')}</span>
        <span className="kettu-ctx__tag">{t('usage.estimates.tag')}</span>
      </div>
      {disconnected ? (
        <p className="kettu-ctx__defs-note">{t('usage.estimates.disconnected')}</p>
      ) : !reading ? (
        <div aria-label={t('usage.estimates.loading')}>
          {[2 / 5, 3 / 5].map((width) => (
            <div key={width} className="kettu-ctx__def">
              <Skeleton className="h-3" style={{ width: `${width * 100}%` }} />
            </div>
          ))}
        </div>
      ) : failed ? (
        <BreakdownError
          message={
            'error' in reading
              ? t('usage.breakdown.error', { error: reading.error })
              : t('usage.estimates.readFailed')
          }
          onRetry={retry}
        />
      ) : (
        <>
          <EstimateList
            name={t('usage.estimates.skills')}
            items={estimates?.skills ?? null}
            {...listState('skills')}
          />
          <EstimateList
            name={t('usage.estimates.mcpServers')}
            items={estimates?.mcpServers ?? null}
            {...listState('mcpServers')}
          />
          <p className="kettu-ctx__defs-note">
            {t('usage.estimates.note', { agent: agentName || t('usage.estimates.agentFallback') })}
          </p>
        </>
      )}
    </section>
  )
}

/** One kind of definition: its estimated size, opening the size of each. */
function EstimateList({
  name,
  items,
  ...state
}: {
  name: string
  items: ContextDefinitionEstimate[] | null
} & ListState) {
  const { t } = useTranslation('composer')
  const tokenUnit = useTokenUnit()
  const known = items?.map((item) => item.tokens).filter((count) => count !== null) ?? []
  const total = known.reduce((sum, count) => sum + count, 0)
  const estimate = (count: number | null): string => {
    if (count === null) return t('usage.estimates.unavailable')
    const formatted = tokens(count, tokenUnit)
    return count === 0 ? formatted : t('usage.estimates.count', { count: formatted })
  }
  const unknown = !items || (items.length > 0 && known.length === 0)
  const partial = !unknown && known.length < items.length
  const empty = !items || items.length === 0
  return (
    <Collapsible {...state}>
      <CollapsibleTrigger disabled={empty} className="group/def kettu-ctx__def">
        <span className="kettu-ctx__def-swatch" aria-hidden />
        <span className="kettu-ctx__def-name">
          <span className="truncate">{name}</span>
          {!empty && (
            <Glyph
              icon={ArrowDown01Icon}
              size={12}
              className="shrink-0 transition-transform duration-(--duration-fast) group-data-panel-open/def:rotate-180 motion-reduce:transition-none"
            />
          )}
        </span>
        {partial && <span className="kettu-ctx__tag">{t('usage.estimates.partial')}</span>}
        <span className="kettu-ctx__def-value tabular">{estimate(unknown ? null : total)}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className={PANEL}>
        <ul className="kettu-ctx__def-items tabular">
          {(items ?? []).map((item, index) => (
            <li key={index}>
              <span className="truncate" title={item.name}>
                {item.name}
              </span>
              <span>{estimate(item.tokens)}</span>
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  )
}

/** Plan and limit breakdown for sidebar account hover cards, sharing the wave-fill card layout. */
export function PlanPart({
  limits,
  holding,
  account,
  showHeader = true,
}: {
  limits: PlanLimit[]
  holding?: PlanLimit[]
  account: AgentAccount | null
  /** Pass false when the hover card already shows the plan tier in its top row. */
  showHeader?: boolean
}) {
  const { t } = useTranslation('composer')
  const plan = account?.label ? joinPlanTier(account.label, account.tier) : null
  if (!showHeader) {
    return <PlanLimitGroups limits={limits} holding={holding} />
  }
  return (
    <div className="flex flex-col gap-2 text-hint">
      <div className="kettu-ctx__plan-head">
        <span className="kettu-ctx__plan-title">
          <span>{t('usage.limits.title')}</span>
          <PlanViewToggle />
        </span>
        {plan && (
          <span className="kettu-ctx__tier" title={plan}>
            {plan}
          </span>
        )}
      </div>
      <PlanLimitGroups limits={limits} holding={holding} />
    </div>
  )
}
