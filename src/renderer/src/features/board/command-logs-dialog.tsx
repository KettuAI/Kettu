import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowDown02Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Clock01Icon,
  ComputerTerminal01Icon,
  Copy01Icon,
  Download01Icon,
  File02Icon,
  InformationCircleIcon,
  Message01Icon,
  RefreshIcon,
  Search01Icon,
  SidebarRightIcon,
  StopIcon,
  TextWrapIcon,
  Tick02Icon,
  Timer02Icon,
  ViewIcon,
  WorkflowSquare01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Button } from '@renderer/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@renderer/components/ui/dialog'
import { copyOrTell } from '@renderer/lib/clipboard'
import { ansiRuns, type AnsiRun } from '@renderer/features/session/entries/shell'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { fullTime, scheduledTime, shortDuration } from '@renderer/lib/format'
import { formatShortcut } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { revealMessage } from '@renderer/stores/reveal'
import { resolveScheduledFireAt } from '@shared/scheduled-tasks'
import {
  countLinesSincePause,
  deriveEarlierBarState,
  findLineMatchRanges,
  projectMatchesToRuns,
  type LogMatchRange,
  type PausedLogPosition,
} from '@shared/board-run-log'
import { createImeCompositionGuard, resolveSearchEnterNavigationDelta } from '@shared/ime-guard'
import { lastLine } from './board-model'
import {
  classifyLogLine,
  formatByteSize,
  runWithoutLog,
  type CommandRunKind,
  type LogLineLevel,
  type SessionCommandRun,
} from './command-runs-model'
import { Clock } from './row-parts'
import { useTaskStopAction } from './scheduled-task-control'
import { useFullRun } from './use-full-run'
import { useStopTask } from './use-stop-task'
import { useCommandLog } from './use-task-log'
import { rowGlide } from '@renderer/lib/row-glide'

const RUNS_GLIDE = rowGlide('.kl-run-item', '[data-selected]')

type RunListFilter = 'all' | 'live' | 'failed'

const ANSI_TONE_CLASS = {
  red: 'kl-ansi-red',
  green: 'kl-ansi-green',
  dim: 'kl-ansi-dim',
  bold: 'kl-ansi-bold',
} as const

interface RenderedLogLine {
  lineNumber: number
  runs: readonly AnsiRun[]
  plain: string
  plainLower: string
  level: LogLineLevel
}

function runIcon(run: SessionCommandRun) {
  if (run.kind === 'timer') return Timer02Icon
  if (run.kind === 'cron') return Clock01Icon
  if (run.status === 'running') {
    if (run.kind === 'workflow') return WorkflowSquare01Icon
    return run.kind === 'monitor' ? ViewIcon : ComputerTerminal01Icon
  }
  if (run.status === 'failed') return Cancel01Icon
  if (run.status === 'stopped') return StopIcon
  return Tick02Icon
}

function runTone(run: SessionCommandRun): 'info' | 'success' | 'danger' | 'draft' {
  if (run.isSchedule) return 'info'
  if (run.status === 'running') return run.kind === 'monitor' ? 'info' : 'success'
  if (run.status === 'failed') return 'danger'
  if (run.status === 'stopped') return 'draft'
  return 'success'
}

function formatClockTime(timestampMs: number | null): string | null {
  if (timestampMs === null || !Number.isFinite(timestampMs)) return null
  const date = new Date(timestampMs)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

function safeDownloadFilename(run: SessionCommandRun): string {
  const slug = run.title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return `${slug || run.id}.log`
}

function scheduleModeLabel(kind: CommandRunKind): string {
  return kind === 'cron' ? 'Recurring cron' : 'One-shot timer'
}

const EMPTY_MATCH_RANGES: readonly LogMatchRange[] = []

/** Renders a single ANSI-parsed log line with optional search highlighting and match index. */
const LogLineRow = memo(function LogLineRow({
  lineNumber,
  level,
  runs,
  matchRanges,
  matchStartIndex,
  activeMatchIndex,
}: {
  lineNumber: number
  level: LogLineLevel
  runs: readonly AnsiRun[]
  matchRanges: readonly LogMatchRange[]
  matchStartIndex: number
  activeMatchIndex: number
}) {
  let textContent: React.ReactNode
  if (runs.length === 0) {
    textContent = ' '
  } else if (matchRanges.length === 0) {
    textContent = runs.map((run, idx) =>
      run.tone ? (
        <span key={idx} className={ANSI_TONE_CLASS[run.tone]}>
          {run.text}
        </span>
      ) : (
        run.text
      ),
    )
  } else {
    const highlighted = projectMatchesToRuns(runs, matchRanges, matchStartIndex)
    textContent = highlighted.map((run, runIdx) => {
      const content = run.fragments.map((fragment, fragIdx) => {
        if (fragment.matchIndex === null) return fragment.text
        const isCur = fragment.matchIndex === activeMatchIndex
        return (
          <mark
            key={`${runIdx}-m-${fragment.matchIndex}-${fragIdx}`}
            data-match-idx={fragment.matchIndex}
            className={isCur ? 'kl-hit kl-hit--cur' : 'kl-hit'}
          >
            {fragment.text}
          </mark>
        )
      })
      return run.tone ? (
        <span key={runIdx} className={ANSI_TONE_CLASS[run.tone]}>
          {content}
        </span>
      ) : (
        <span key={runIdx}>{content}</span>
      )
    })
  }

  return (
    <div className="kl-log-line" data-level={level}>
      <span className="kl-ln tabular">{lineNumber}</span>
      <span className="kl-lt">{textContent}</span>
    </div>
  )
})

const RunListItem = memo(function RunListItem({
  run,
  isSelected,
  stoppedLabel,
  onSelectRun,
}: {
  run: SessionCommandRun
  isSelected: boolean
  stoppedLabel: string
  onSelectRun: (runId: string) => void
}) {
  const now = useNow()
  const tone = runTone(run)
  const tailLine = useMemo(
    () => (run.isSchedule || !run.entryOutput ? null : lastLine(run.entryOutput)),
    [run.isSchedule, run.entryOutput],
  )
  const subtitle = run.isSchedule ? run.command : (tailLine ?? run.command)
  const isLive = run.status === 'running'
  const nextFireAt = isLive && run.isSchedule ? resolveScheduledFireAt(run.schedule, now) : null
  const metricText = isLive
    ? run.isSchedule
      ? nextFireAt !== null
        ? scheduledTime(nextFireAt, now)
        : (run.schedule?.cron ?? null)
      : null
    : run.status === 'failed' && run.exitCode !== null
      ? `exit ${run.exitCode}`
      : run.durationMs !== null
        ? shortDuration(run.durationMs)
        : run.status === 'stopped'
          ? stoppedLabel
          : null

  return (
    <button
      type="button"
      className="kl-run-item"
      data-selected={isSelected || undefined}
      aria-current={isSelected || undefined}
      onClick={() => onSelectRun(run.id)}
    >
      <span className={`kl-run-item__icon kb-mark kb-mark--${tone}`}>
        <PaneIcon icon={runIcon(run)} size={13} />
      </span>
      <div className="kl-run-item__top">
        <span className="kl-run-item__title">{run.title}</span>
        <span
          className={
            run.status === 'failed'
              ? 'kl-run-item__meta kl-run-item__meta--danger tabular'
              : 'kl-run-item__meta tabular'
          }
        >
          {isLive && !run.isSchedule && <TurnDots phase="working" className="kl-inline-dots" />}
          {isLive && !run.isSchedule && run.startedAt !== null ? (
            <Clock since={run.startedAt} />
          ) : (
            metricText
          )}
        </span>
      </div>
      <div className="kl-run-item__sub">{subtitle}</div>
    </button>
  )
})

/**
 * 居中两栏完整运行记录弹窗（Layer 2）：
 * - 左栏（可折叠）：聚合当前会话全部命令运行记录（含后台任务与对话流内所有 shell 命令），支持 All/Live/Failed 与 ↑↓ 切换；
 * - 右栏：完整分页日志检视器，默认开启自动换行（Wrap），支持 ⌘F 搜索高亮、警告/错误过滤、Live tail 跟随、定位回对话与导出 .log。
 */
export function CommandLogsDialog({
  sessionId,
  runs,
  openRunId,
  onOpenChange,
  onSelectRun,
}: {
  sessionId: string
  runs: readonly SessionCommandRun[]
  openRunId: string | null
  onOpenChange: (open: boolean) => void
  onSelectRun: (runId: string) => void
}) {
  const { t } = useTranslation('board')
  const open = openRunId !== null

  const [railCollapsed, setRailCollapsed] = useState(false)
  const [listFilter, setListFilter] = useState<RunListFilter>('all')
  const [cmdExpanded, setCmdExpanded] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [activeMatch, setActiveMatch] = useState(0)
  const [onlyIssues, setOnlyIssues] = useState(false)
  // 默认开启自动换行，避免长编译报错被右边缘截断（用户可一键切换横向滚动）。
  const [wrapLines, setWrapLines] = useState(true)
  const [followLive, setFollowLive] = useState(true)
  const [pausedAt, setPausedAt] = useState<PausedLogPosition | null>(null)
  const [copiedKey, setCopiedKey] = useState<'cmd' | 'log' | 'path' | null>(null)
  const shownRunId = useRef<string | null>(null)
  const [seenRunId, setSeenRunId] = useState<string | null>(openRunId)
  const [searchIme] = useState(createImeCompositionGuard)

  const searchInputRef = useRef<HTMLInputElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)

  const liveCount = useMemo(() => runs.filter((run) => run.status === 'running').length, [runs])
  const failedCount = useMemo(() => runs.filter((run) => run.status === 'failed').length, [runs])

  const filteredRuns = useMemo(() => {
    if (listFilter === 'live') return runs.filter((run) => run.status === 'running')
    if (listFilter === 'failed') return runs.filter((run) => run.status === 'failed')
    return runs
  }, [runs, listFilter])

  const selectedRun = useMemo(() => {
    if (!openRunId) return null
    return runs.find((run) => run.id === openRunId) ?? filteredRuns[0] ?? runs[0] ?? null
  }, [openRunId, runs, filteredRuns])

  const log = useCommandLog(sessionId, selectedRun, open)
  const full = useFullRun(sessionId, selectedRun, open)
  const noLog = selectedRun !== null && runWithoutLog(selectedRun)
  const {
    stop,
    stopping,
    requested,
    error: stopError,
  } = useStopTask(sessionId, selectedRun?.taskId ?? '')
  const now = useNow()
  const stopAction = useTaskStopAction(
    sessionId,
    null,
    selectedRun?.stopCapability ?? 'none',
    selectedRun?.isSchedule ?? false,
  )
  const selectedFireAt =
    selectedRun?.isSchedule && selectedRun.status === 'running'
      ? resolveScheduledFireAt(selectedRun.schedule, now)
      : null

  // 切换选中记录时在 render 阶段同步重置瞬态状态（保留用户对 Wrap 与左栏折叠的偏好）。
  const selectedId = selectedRun?.id ?? null
  if (selectedId !== seenRunId) {
    setSeenRunId(selectedId)
    setCmdExpanded(false)
    setSearchQuery('')
    setActiveMatch(0)
    setOnlyIssues(false)
    setFollowLive(true)
    setPausedAt(null)
    setCopiedKey(null)
  }

  useLayoutEffect(() => {
    shownRunId.current = selectedId
  }, [selectedId])

  useEffect(() => {
    searchIme.reset()
  }, [open, selectedId, selectedRun?.isSchedule, searchIme])

  useEffect(() => {
    if (!copiedKey) return
    const timer = setTimeout(() => setCopiedKey(null), 1500)
    return () => clearTimeout(timer)
  }, [copiedKey])

  const parsedLines = useMemo<RenderedLogLine[]>(() => {
    if (!log.text) return []
    const trimmed = log.text.endsWith('\n') ? log.text.slice(0, -1) : log.text
    if (!trimmed) return []
    return trimmed.split('\n').map((raw, idx) => {
      const runs = ansiRuns(raw)
      const plain =
        runs.length === 0
          ? ''
          : runs.length === 1
            ? runs[0]!.text
            : runs.map((r) => r.text).join('')
      return {
        lineNumber: idx + 1,
        runs,
        plain,
        plainLower: plain.toLowerCase(),
        level: classifyLogLine(plain),
      }
    })
  }, [log.text])

  const issueCount = useMemo(
    () => parsedLines.filter((line) => line.level === 'error' || line.level === 'warn').length,
    [parsedLines],
  )

  const visibleLines = useMemo(
    () =>
      onlyIssues
        ? parsedLines.filter((line) => line.level === 'error' || line.level === 'warn')
        : parsedLines,
    [parsedLines, onlyIssues],
  )

  const trimmedQuery = searchQuery.trim()
  const lowerQuery = trimmedQuery.toLowerCase()
  const { lineMatches, lineMatchOffsets, totalMatches } = useMemo(() => {
    if (!lowerQuery) {
      return {
        lineMatches: [] as readonly (readonly LogMatchRange[])[],
        lineMatchOffsets: [] as number[],
        totalMatches: 0,
      }
    }
    const matches: (readonly LogMatchRange[])[] = []
    const offsets: number[] = []
    let total = 0
    for (const line of visibleLines) {
      offsets.push(total)
      const ranges = findLineMatchRanges(line.plain, line.plainLower, lowerQuery)
      matches.push(ranges)
      total += ranges.length
    }
    return { lineMatches: matches, lineMatchOffsets: offsets, totalMatches: total }
  }, [visibleLines, lowerQuery])

  const clampedMatch = totalMatches > 0 ? activeMatch % totalMatches : 0
  const { text: logText, startOffset, endOffset, generation } = log
  const unseenLines = useMemo(
    () =>
      pausedAt === null
        ? 0
        : countLinesSincePause({ text: logText, startOffset, endOffset, generation }, pausedAt),
    [pausedAt, logText, startOffset, endOffset, generation],
  )

  // 运行中日志追加时自动跟随滚底。
  useEffect(() => {
    if (!open || !selectedRun || selectedRun.isSchedule) return
    const el = viewportRef.current
    if (!el) return
    if (selectedRun.status === 'running' && followLive && !trimmedQuery) {
      el.scrollTop = el.scrollHeight
    }
  }, [parsedLines.length, open, selectedRun, followLive, trimmedQuery])

  const scrollToMatch = useCallback((matchIndex: number) => {
    requestAnimationFrame(() => {
      const target = viewportRef.current?.querySelector<HTMLElement>(
        `mark[data-match-idx="${matchIndex}"]`,
      )
      target?.scrollIntoView({ block: 'center' })
    })
  }, [])

  const stepMatch = useCallback(
    (delta: number) => {
      if (totalMatches === 0) return
      const next = (clampedMatch + delta + totalMatches) % totalMatches
      setActiveMatch(next)
      scrollToMatch(next)
    },
    [clampedMatch, totalMatches, scrollToMatch],
  )

  // 弹窗内部键盘快捷键：⌘F 搜索、↑↓ 切换记录。
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
        if (noLog) return
        event.preventDefault()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
        return
      }
      if (
        (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
        document.activeElement !== searchInputRef.current &&
        filteredRuns.length > 1
      ) {
        event.preventDefault()
        const cur = filteredRuns.findIndex((run) => run.id === selectedRun?.id)
        const start = cur >= 0 ? cur : 0
        const next =
          event.key === 'ArrowDown'
            ? (start + 1) % filteredRuns.length
            : (start - 1 + filteredRuns.length) % filteredRuns.length
        const target = filteredRuns[next]
        if (target) onSelectRun(target.id)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, filteredRuns, selectedRun, noLog, onSelectRun])

  const handleLocateInChat = () => {
    if (!selectedRun?.entryId) return
    revealMessage({ sessionId, entryId: selectedRun.entryId, pos: null })
    onOpenChange(false)
  }

  const handleCopyText = (key: 'cmd' | 'log' | 'path', value: string | null) => {
    if (!value) return
    const runId = selectedId
    void copyOrTell(value, () => {
      // Another run may be shown by the time the copy ends.
      if (shownRunId.current === runId) setCopiedKey(key)
    })
  }

  const handleDownloadLog = () => {
    if (!selectedRun || !log.copyText) return
    const blob = new Blob([log.copyText], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = safeDownloadFilename(selectedRun)
    document.body.appendChild(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
  }

  const handleViewportScroll = (event: React.UIEvent<HTMLDivElement>) => {
    if (!selectedRun || selectedRun.status !== 'running' || selectedRun.isSchedule) return
    const { scrollTop, clientHeight, scrollHeight } = event.currentTarget
    const atBottom = scrollHeight - scrollTop - clientHeight < 14
    if (!atBottom && followLive) {
      setFollowLive(false)
      setPausedAt({ endOffset: log.endOffset, generation: log.generation })
    } else if (atBottom && !followLive) {
      setFollowLive(true)
      setPausedAt(null)
    }
  }

  const runningRuns = filteredRuns.filter((run) => run.status === 'running')
  const endedRuns = filteredRuns.filter((run) => run.status !== 'running')

  const statusPillLabel = (run: SessionCommandRun): string => {
    if (run.isSchedule && run.status === 'running') return t('logs.statusScheduled')
    if (run.kind === 'timer') return t('logs.statusTimer')
    if (run.kind === 'cron') return t('logs.statusCron')
    if (run.status === 'running') {
      return run.kind === 'monitor' ? t('status.terminal.watching') : t('status.terminal.running')
    }
    if (run.status === 'failed') {
      return run.exitCode !== null
        ? t('detail.exit', { code: run.exitCode })
        : t('logs.statusFailed')
    }
    if (run.status === 'stopped') return t('logs.statusStopped')
    return run.exitCode !== null ? t('detail.exit', { code: run.exitCode }) : t('logs.statusDone')
  }

  const runSourceLabel = (run: SessionCommandRun): string => {
    if (run.isSchedule) return t('logs.sourceSchedule')
    if (run.isBackground) return t('logs.sourceBackground')
    return t('logs.sourceCommand')
  }

  const stoppedLabel = t('logs.statusStopped')
  const renderRunItem = (run: SessionCommandRun) => (
    <RunListItem
      key={run.id}
      run={run}
      isSelected={run.id === selectedRun?.id}
      stoppedLabel={stoppedLabel}
      onSelectRun={onSelectRun}
    />
  )

  const canStopSelected =
    selectedRun !== null &&
    selectedRun.status === 'running' &&
    selectedRun.taskId !== undefined &&
    (stopAction.mode === 'stop' || stopAction.mode === 'ask_agent')
  const canRestartSelected =
    selectedRun !== null &&
    selectedRun.status === 'running' &&
    selectedRun.taskId !== undefined &&
    stopAction.mode === 'restart'
  const isAskAgent = stopAction.mode === 'ask_agent'
  const hasLogContent = parsedLines.length > 0
  const readingFull = !hasLogContent && full.loading
  const readError = log.error ?? full.error
  const earlierBar = deriveEarlierBarState(log)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="viewer" showCloseButton className="kl-dialog">
        <DialogHeader className="shrink-0">
          <DialogTitle>{t('logs.title')}</DialogTitle>
        </DialogHeader>
        <div className="kl-modal">
          {/* 左栏：当前会话全部命令运行记录 */}
          <aside className="kl-rail" data-collapsed={railCollapsed || undefined}>
            <div className="kl-rail-head">
              <div className="kl-rail-title">
                <span className="kl-rail-label">{t('logs.filterAll')}</span>
                <span className="kl-count-pill tabular">{runs.length}</span>
              </div>
              <Button
                variant="ghost"
                size="icon-xs"
                title={t('logs.collapseList')}
                aria-label={t('logs.collapseList')}
                onClick={() => setRailCollapsed(true)}
              >
                <PaneIcon icon={SidebarRightIcon} size={14} />
              </Button>
            </div>
            <div className="kl-seg-wrap">
              <SegmentedControl
                kind="tabs"
                variant="tray"
                size="sm"
                fullWidth
                className="ui-segc--row"
                aria-label={t('logs.title')}
                value={listFilter}
                onChange={setListFilter}
                options={[
                  { value: 'all', label: t('logs.filterAll'), count: runs.length },
                  { value: 'live', label: t('logs.filterLive'), count: liveCount },
                  { value: 'failed', label: t('logs.filterFailed'), count: failedCount },
                ]}
              />
            </div>
            <div ref={RUNS_GLIDE} className="kl-list">
              {filteredRuns.length === 0 ? (
                <p className="kl-list-empty">{t('logs.emptyRuns')}</p>
              ) : (
                <>
                  {runningRuns.length > 0 && (
                    <>
                      <div className="kl-group-label">{t('logs.groupRunning')}</div>
                      {runningRuns.map(renderRunItem)}
                    </>
                  )}
                  {endedRuns.length > 0 && (
                    <>
                      <div className="kl-group-label">{t('logs.groupEnded')}</div>
                      {endedRuns.map(renderRunItem)}
                    </>
                  )}
                </>
              )}
            </div>
          </aside>

          {/* 右栏：选中命令的完整日志检视器 */}
          <section className="kl-main">
            {selectedRun ? (
              <>
                <div className="kl-header">
                  <div className="kl-header-top">
                    {railCollapsed && (
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        title={t('logs.expandList')}
                        aria-label={t('logs.expandList')}
                        onClick={() => setRailCollapsed(false)}
                      >
                        <PaneIcon icon={SidebarRightIcon} size={14} />
                      </Button>
                    )}
                    <span className={`kb-mark kb-mark--${runTone(selectedRun)}`}>
                      <PaneIcon icon={runIcon(selectedRun)} size={13} />
                    </span>
                    <span className="kl-header-title" title={selectedRun.title}>
                      {selectedRun.title}
                    </span>
                    <span className={`kl-status-pill kl-status-pill--${runTone(selectedRun)}`}>
                      {selectedRun.status === 'running' && !selectedRun.isSchedule && (
                        <TurnDots phase="working" className="kl-inline-dots" />
                      )}
                      <span>{statusPillLabel(selectedRun)}</span>
                    </span>
                    <div className="kl-header-acts">
                      {selectedRun.entryId && (
                        <Button variant="outline" size="xs" onClick={handleLocateInChat}>
                          <PaneIcon icon={Message01Icon} size={12} />
                          {t('actions.locateInChat')}
                        </Button>
                      )}
                      {canStopSelected && (
                        <Button
                          variant={isAskAgent ? 'outline' : 'destructive-tint'}
                          size="xs"
                          disabled={stopping}
                          onClick={stop}
                        >
                          {stopping ? (
                            <TurnDots phase="working" className="kl-inline-dots" />
                          ) : (
                            <PaneIcon icon={isAskAgent ? Message01Icon : StopIcon} size={12} />
                          )}
                          {stopping
                            ? t(
                                isAskAgent
                                  ? 'actions.requestingCancel'
                                  : selectedRun.isSchedule
                                    ? 'actions.cancelling'
                                    : 'actions.stopping',
                              )
                            : isAskAgent
                              ? t(requested ? 'actions.cancelRequested' : 'actions.requestCancel')
                              : t(selectedRun.isSchedule ? 'actions.cancel' : 'actions.stop')}
                        </Button>
                      )}
                      {canRestartSelected && (
                        <Button
                          variant="outline"
                          size="xs"
                          disabled={stopAction.restarting}
                          onClick={stopAction.onRestart}
                        >
                          {stopAction.restarting ? (
                            <TurnDots phase="working" className="kl-inline-dots" />
                          ) : (
                            <PaneIcon icon={RefreshIcon} size={12} />
                          )}
                          {t(
                            stopAction.restarting ? 'actions.restarting' : 'actions.restartToStop',
                          )}
                        </Button>
                      )}
                    </div>
                  </div>

                  {/* 命令条 */}
                  {!(noLog && selectedRun.kind === 'workflow') && (
                    <div className="kl-cmd-strip">
                      <button
                        type="button"
                        className={
                          cmdExpanded ? 'kl-cmd-code kl-cmd-code--expanded' : 'kl-cmd-code'
                        }
                        title={t(cmdExpanded ? 'actions.collapseCommand' : 'actions.expandCommand')}
                        onClick={() => setCmdExpanded((prev) => !prev)}
                      >
                        {selectedRun.command}
                      </button>
                      <Button
                        variant="ghost"
                        size="xs"
                        className="kl-cmd-copy"
                        onClick={() => handleCopyText('cmd', selectedRun.command)}
                      >
                        <PaneIcon icon={copiedKey === 'cmd' ? Tick02Icon : Copy01Icon} size={12} />
                        {t(copiedKey === 'cmd' ? 'actions.copied' : 'actions.copyCommand')}
                      </Button>
                    </div>
                  )}

                  {/* 元信息条 */}
                  <div className="kl-meta-strip">
                    <span className="kl-meta-kv">
                      <span>{t('logs.metaSource')}</span>
                      <code>{runSourceLabel(selectedRun)}</code>
                    </span>
                    {formatClockTime(selectedRun.startedAt) && (
                      <span className="kl-meta-kv">
                        <span>{t('logs.metaStarted')}</span>
                        <code className="tabular">{formatClockTime(selectedRun.startedAt)}</code>
                      </span>
                    )}
                    {selectedRun.isSchedule && selectedRun.status === 'running' ? (
                      selectedFireAt !== null ? (
                        <span className="kl-meta-kv" title={fullTime(selectedFireAt)}>
                          <span>{t('logs.metaNextRun')}</span>
                          <code className="tabular">{scheduledTime(selectedFireAt, now)}</code>
                        </span>
                      ) : null
                    ) : (selectedRun.status === 'running' && selectedRun.startedAt !== null) ||
                      selectedRun.durationMs !== null ? (
                      <span className="kl-meta-kv">
                        <span>{t('logs.metaDuration')}</span>
                        <code className="tabular">
                          {selectedRun.status === 'running' && selectedRun.startedAt !== null ? (
                            <Clock since={selectedRun.startedAt} />
                          ) : (
                            shortDuration(selectedRun.durationMs!)
                          )}
                        </code>
                      </span>
                    ) : null}
                    {!noLog && (hasLogContent || (!readingFull && !readError)) && (
                      <span className="kl-meta-kv">
                        <span>{t('logs.metaSize')}</span>
                        <code className="tabular">
                          {/* Lines not loaded yet cannot be counted beside the whole size. */}
                          {!log.hasEarlier &&
                            `${t('detail.linesCount', { count: parsedLines.length })} · `}
                          {formatByteSize(log.totalBytes)}
                        </code>
                      </span>
                    )}
                  </div>
                  {stopError && (
                    <p role="alert" className="kl-inline-err">
                      {stopError}
                    </p>
                  )}
                </div>

                {/* 日志工具栏（调度类无日志任务隐藏） */}
                {!noLog && (
                  <div className="kl-toolbar">
                    <div className="kl-search">
                      <PaneIcon icon={Search01Icon} size={13} className="kl-search__icon" />
                      <input
                        ref={searchInputRef}
                        type="text"
                        value={searchQuery}
                        placeholder={t('logs.searchPlaceholder', {
                          shortcut: formatShortcut('Mod+F'),
                        })}
                        onChange={(event) => {
                          setSearchQuery(event.target.value)
                          setActiveMatch(0)
                        }}
                        onBlur={() => searchIme.reset()}
                        onCompositionStart={() => searchIme.onCompositionStart()}
                        onCompositionEnd={() => searchIme.onCompositionEnd()}
                        onKeyDown={(event) => {
                          const delta = resolveSearchEnterNavigationDelta(event, {
                            imeGuard: searchIme,
                          })
                          if (delta !== 0) {
                            event.preventDefault()
                            stepMatch(delta)
                          }
                        }}
                      />
                      {trimmedQuery !== '' && (
                        <>
                          <span className="kl-search-count tabular">
                            {totalMatches > 0 ? `${clampedMatch + 1}/${totalMatches}` : '0/0'}
                          </span>
                          <div className="kl-search-nav">
                            <button
                              type="button"
                              className="kl-mini-icon"
                              title={t('logs.prevMatch')}
                              aria-label={t('logs.prevMatch')}
                              onClick={() => stepMatch(-1)}
                            >
                              <PaneIcon icon={ArrowUp01Icon} size={12} />
                            </button>
                            <button
                              type="button"
                              className="kl-mini-icon"
                              title={t('logs.nextMatch')}
                              aria-label={t('logs.nextMatch')}
                              onClick={() => stepMatch(1)}
                            >
                              <PaneIcon icon={ArrowDown01Icon} size={12} />
                            </button>
                            <button
                              type="button"
                              className="kl-mini-icon"
                              title={t('logs.clearSearch')}
                              aria-label={t('logs.clearSearch')}
                              onClick={() => {
                                searchIme.reset()
                                setSearchQuery('')
                                setActiveMatch(0)
                              }}
                            >
                              <PaneIcon icon={Cancel01Icon} size={11} />
                            </button>
                          </div>
                        </>
                      )}
                    </div>

                    <div className="kl-filter-pills">
                      <button
                        type="button"
                        className="kl-fpill"
                        data-active={!onlyIssues || undefined}
                        onClick={() => setOnlyIssues(false)}
                      >
                        {t('logs.levelAll')}
                      </button>
                      <button
                        type="button"
                        className="kl-fpill kl-fpill--danger"
                        data-active={onlyIssues || undefined}
                        onClick={() => setOnlyIssues((prev) => !prev)}
                      >
                        <span className="kl-fpill-dot" />
                        <span>
                          {t('logs.levelIssues')} ({issueCount})
                        </span>
                      </button>
                    </div>

                    <div className="kl-tool-right">
                      <button
                        type="button"
                        className="kl-tool-btn"
                        data-active={wrapLines || undefined}
                        title={t('logs.wrapHint')}
                        onClick={() => setWrapLines((prev) => !prev)}
                      >
                        <PaneIcon icon={TextWrapIcon} size={13} />
                        <span>{t('logs.wrap')}</span>
                      </button>
                      {selectedRun.status === 'running' && (
                        <button
                          type="button"
                          className="kl-tool-btn"
                          data-active={followLive || undefined}
                          title={t('logs.liveTailHint')}
                          onClick={() => {
                            const next = !followLive
                            setFollowLive(next)
                            if (next) {
                              setPausedAt(null)
                              if (viewportRef.current) {
                                viewportRef.current.scrollTop = viewportRef.current.scrollHeight
                              }
                            } else {
                              setPausedAt({ endOffset: log.endOffset, generation: log.generation })
                            }
                          }}
                        >
                          <PaneIcon icon={ArrowDown02Icon} size={13} />
                          <span>{t('logs.liveTail')}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="kl-tool-btn"
                        disabled={!hasLogContent}
                        onClick={() => handleCopyText('log', log.copyText)}
                      >
                        <PaneIcon icon={copiedKey === 'log' ? Tick02Icon : Copy01Icon} size={13} />
                        <span>{t(copiedKey === 'log' ? 'actions.copied' : 'logs.copyLog')}</span>
                      </button>
                      <button
                        type="button"
                        className="kl-tool-btn kl-tool-btn--icon"
                        disabled={!hasLogContent}
                        title={t('logs.downloadLog')}
                        aria-label={t('logs.downloadLog')}
                        onClick={handleDownloadLog}
                      >
                        <PaneIcon icon={Download01Icon} size={13} />
                      </button>
                    </div>
                  </div>
                )}

                {/* 日志主体或边界空态 */}
                <div className="kl-viewport-wrap">
                  <div
                    ref={viewportRef}
                    className="kl-viewport"
                    data-wrap={wrapLines || undefined}
                    data-selectable=""
                    onScroll={handleViewportScroll}
                  >
                    {selectedRun.isSchedule ? (
                      <div className="kl-empty">
                        <div className="kl-empty-icon">
                          <PaneIcon icon={runIcon(selectedRun)} size={20} />
                        </div>
                        <div className="kl-empty-title">{t('logs.noLogTitle')}</div>
                        <p className="kl-empty-desc">{t('logs.noLogScheduleDesc')}</p>
                        <dl className="kl-empty-meta">
                          <dt>{t('logs.scheduleMode')}</dt>
                          <dd>{scheduleModeLabel(selectedRun.kind)}</dd>
                          {selectedFireAt !== null && (
                            <>
                              <dt>{t('logs.scheduleNextAt')}</dt>
                              <dd>{fullTime(selectedFireAt)}</dd>
                            </>
                          )}
                          {selectedRun.schedule?.durationSeconds !== undefined && (
                            <>
                              <dt>{t('logs.scheduleDuration')}</dt>
                              <dd>{shortDuration(selectedRun.schedule.durationSeconds * 1000)}</dd>
                            </>
                          )}
                          {selectedRun.schedule?.cron && (
                            <>
                              <dt>{t('logs.scheduleCron')}</dt>
                              <dd>{selectedRun.schedule.cron}</dd>
                            </>
                          )}
                          {selectedRun.schedule?.condition && (
                            <>
                              <dt>{t('logs.scheduleCondition')}</dt>
                              <dd>{selectedRun.schedule.condition}</dd>
                            </>
                          )}
                          {selectedRun.summary && (
                            <>
                              <dt>{t('logs.scheduleOutcome')}</dt>
                              <dd>{selectedRun.summary}</dd>
                            </>
                          )}
                        </dl>
                        {selectedRun.status === 'running' && stopAction.mode === 'guidance' && (
                          <p className="kl-empty-desc">
                            {t(
                              stopAction.quotaLimited
                                ? 'actions.stopScheduleQuotaGuidance'
                                : 'detail.stopScheduleGuidance',
                            )}
                          </p>
                        )}
                        <div className="kl-empty-acts">
                          {selectedRun.entryId && (
                            <Button variant="default" size="sm" onClick={handleLocateInChat}>
                              <PaneIcon icon={Message01Icon} size={13} />
                              {t('actions.locateInChat')}
                            </Button>
                          )}
                          {canStopSelected && (
                            <Button
                              variant={isAskAgent ? 'outline' : 'destructive-tint'}
                              size="sm"
                              disabled={stopping}
                              onClick={stop}
                            >
                              {stopping ? (
                                <TurnDots phase="working" className="kl-inline-dots" />
                              ) : (
                                <PaneIcon icon={isAskAgent ? Message01Icon : StopIcon} size={13} />
                              )}
                              {stopping
                                ? t(isAskAgent ? 'actions.requestingCancel' : 'actions.cancelling')
                                : isAskAgent
                                  ? t(
                                      requested
                                        ? 'actions.cancelRequested'
                                        : 'actions.requestCancel',
                                    )
                                  : t('actions.cancel')}
                            </Button>
                          )}
                          {canRestartSelected && (
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={stopAction.restarting}
                              onClick={stopAction.onRestart}
                            >
                              {stopAction.restarting ? (
                                <TurnDots phase="working" className="kl-inline-dots" />
                              ) : (
                                <PaneIcon icon={RefreshIcon} size={13} />
                              )}
                              {t(
                                stopAction.restarting
                                  ? 'actions.restarting'
                                  : 'actions.restartToStop',
                              )}
                            </Button>
                          )}
                        </div>
                      </div>
                    ) : noLog ? (
                      <div className="kl-empty">
                        <div className="kl-empty-icon">
                          <PaneIcon icon={WorkflowSquare01Icon} size={20} />
                        </div>
                        <div className="kl-empty-title">{t('logs.noLogTitle')}</div>
                        <p className="kl-empty-desc">{t('logs.noLogWorkflowDesc')}</p>
                      </div>
                    ) : log.loading || readingFull ? (
                      <div className="kl-empty">
                        <TurnDots phase="working" />
                        <p className="kl-empty-desc">
                          {t(readingFull ? 'logs.loadingOutput' : 'detail.refreshed')}
                        </p>
                      </div>
                    ) : readError && !hasLogContent ? (
                      <div className="kl-empty">
                        <p role="alert" className="kl-inline-err">
                          {t('detail.readFailed', { error: readError })}
                        </p>
                        {full.error && (
                          <Button variant="outline" size="xs" onClick={full.retry}>
                            <PaneIcon icon={RefreshIcon} size={11} />
                            {t('logs.retryLoadEarlier')}
                          </Button>
                        )}
                      </div>
                    ) : !hasLogContent ? (
                      <div className="kl-empty">
                        <div className="kl-empty-icon">
                          <PaneIcon icon={ComputerTerminal01Icon} size={18} />
                        </div>
                        <p className="kl-empty-desc">{t('logs.noLogOutputDesc')}</p>
                      </div>
                    ) : (
                      <>
                        {log.error && (
                          <div className="kl-earlier-bar kl-earlier-bar--error" role="alert">
                            <span className="kl-earlier-bar__err">
                              {t('detail.readFailed', { error: log.error })}
                            </span>
                          </div>
                        )}
                        {earlierBar.visible && (
                          <div
                            className={
                              earlierBar.error
                                ? 'kl-earlier-bar kl-earlier-bar--error'
                                : 'kl-earlier-bar'
                            }
                          >
                            <div className="kl-earlier-bar__info">
                              {log.hasEarlier && (
                                <span>
                                  {earlierBar.canLoadEarlier
                                    ? t('logs.showingRange', {
                                        shown: formatByteSize(log.shownBytes),
                                        total: formatByteSize(log.totalBytes),
                                      })
                                    : t('logs.showingTailOnly')}
                                </span>
                              )}
                              {earlierBar.error && (
                                <p role="alert" className="kl-earlier-bar__err">
                                  {t('logs.loadEarlierFailed', { error: earlierBar.error })}
                                </p>
                              )}
                            </div>
                            {earlierBar.canLoadEarlier && (
                              <Button
                                variant="outline"
                                size="xs"
                                disabled={earlierBar.loading}
                                onClick={log.loadEarlier}
                              >
                                {earlierBar.loading ? (
                                  <TurnDots phase="working" className="kl-inline-dots" />
                                ) : (
                                  <PaneIcon icon={RefreshIcon} size={11} />
                                )}
                                {t(
                                  earlierBar.buttonAction === 'loading'
                                    ? 'logs.loadingEarlier'
                                    : earlierBar.buttonAction === 'retry'
                                      ? 'logs.retryLoadEarlier'
                                      : 'logs.loadEarlier',
                                )}
                              </Button>
                            )}
                          </div>
                        )}
                        <div className="kl-log-table">
                          {visibleLines.map((line, idx) => {
                            const matchRanges =
                              trimmedQuery.length > 0
                                ? (lineMatches[idx] ?? EMPTY_MATCH_RANGES)
                                : EMPTY_MATCH_RANGES
                            const matchStart = lineMatchOffsets[idx] ?? 0
                            const hasMatches = matchRanges.length > 0
                            const matchEnd = matchStart + matchRanges.length
                            const rowActiveMatch =
                              hasMatches && clampedMatch >= matchStart && clampedMatch < matchEnd
                                ? clampedMatch
                                : -1
                            return (
                              <LogLineRow
                                key={line.lineNumber}
                                lineNumber={line.lineNumber}
                                level={line.level}
                                runs={line.runs}
                                matchRanges={hasMatches ? matchRanges : EMPTY_MATCH_RANGES}
                                matchStartIndex={hasMatches ? matchStart : 0}
                                activeMatchIndex={rowActiveMatch}
                              />
                            )
                          })}
                        </div>
                      </>
                    )}
                  </div>

                  {/* 上滚暂停跟随时浮出「回到底部实时输出」胶囊 */}
                  {!selectedRun.isSchedule && selectedRun.status === 'running' && !followLive && (
                    <button
                      type="button"
                      className="kl-jump-live"
                      onClick={() => {
                        setFollowLive(true)
                        setPausedAt(null)
                        if (viewportRef.current) {
                          viewportRef.current.scrollTop = viewportRef.current.scrollHeight
                        }
                      }}
                    >
                      <PaneIcon icon={ArrowDown02Icon} size={12} />
                      <span>
                        {unseenLines === 0
                          ? t('logs.jumpToLive')
                          : `${t('logs.jumpToLive')} · ${unseenLines === null ? t('logs.newOutput') : `+${unseenLines}`}`}
                      </span>
                    </button>
                  )}
                </div>

                {/* 底部状态栏 */}
                <div className="kl-footer">
                  <button
                    type="button"
                    className="kl-log-path"
                    disabled={!log.logPath}
                    title={log.logPath ? t('logs.copyPath') : undefined}
                    onClick={() => handleCopyText('path', log.logPath)}
                  >
                    <PaneIcon
                      icon={
                        copiedKey === 'path'
                          ? Tick02Icon
                          : log.logPath
                            ? File02Icon
                            : InformationCircleIcon
                      }
                      size={12}
                    />
                    <span>
                      {copiedKey === 'path'
                        ? t('actions.copied')
                        : (log.logPath ??
                          `${runSourceLabel(selectedRun)} · ${t('logs.noLocalFile')}`)}
                    </span>
                  </button>
                  <div className="kl-keys">
                    <span>
                      <kbd className="kl-kbd">⌘F</kbd> {t('logs.keySearch')}
                    </span>
                    <span>
                      <kbd className="kl-kbd">↑↓</kbd> {t('logs.keySwitch')}
                    </span>
                    <span>
                      <kbd className="kl-kbd">Esc</kbd> {t('logs.keyClose')}
                    </span>
                  </div>
                </div>
              </>
            ) : (
              <div className="kl-empty">
                <p className="kl-empty-desc">{t('logs.emptyRuns')}</p>
              </div>
            )}
          </section>
        </div>
      </DialogContent>
    </Dialog>
  )
}
