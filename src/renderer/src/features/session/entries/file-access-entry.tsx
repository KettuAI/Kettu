import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from 'react'
import {
  ArrowRight01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  ComputerIcon,
  Copy01Icon,
  File01Icon,
  FileLockedIcon,
  Folder01Icon,
  MinusSignCircleIcon,
  SquareLock02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import {
  describeFileAccessPath,
  FILE_ACCESS_POLL_MS,
  FILE_ACCESS_TOOL,
  type FileAccessCategory,
  type FileAccessCopiedFile,
  type FileAccessOutcome,
} from '@shared/file-access'
import type { FileAccessEntry as FileAccessEntryModel, ThreadState } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { ApprovalCard } from '@renderer/components/affect/approval-card'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { BrandIcon } from '@renderer/components/brand'
import { Spinner } from '@renderer/components/ui/spinner'
import { errorMessage, host } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { useOtherHost } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThreadsStore } from '@renderer/stores/threads'
import { useWebHostStore } from '@renderer/stores/web-host'
import { rowGlide } from '@renderer/lib/row-glide'
import { useEntry, useEntryAnimation } from '../use-thread'
import { revealWaiting } from './helpers'
import '@renderer/styles/file-access.css'

const glideOptions = rowGlide('.fa-opt', '[data-picked="true"]')

type ChoiceOption = 'fda' | 'single'
type SetupPhase = 'choice' | 'step1' | 'step2'

/** Extracts the user home prefix from a macOS `/Users/<name>/...` path when available. */
function inferHomeDir(paths: readonly string[]): string {
  for (const raw of paths) {
    const match = /^(\/Users\/[^/]+)(?:\/|$)/.exec(raw)
    if (match?.[1]) return match[1]
  }
  return '/Users/user'
}

/** Grey result pill shown inline on settled `Request file access` tool rows. */
export function FileAccessDoneBadge({
  outcome,
  reopened,
  copied,
}: {
  outcome: FileAccessOutcome
  reopened?: boolean
  copied?: readonly FileAccessCopiedFile[]
}) {
  const { t } = useTranslation('session')
  if (outcome === 'granted') {
    return (
      <span className="fa-done">
        <Icon icon={CheckmarkCircle02Icon} size={13} />
        <span>{reopened ? t('fileAccess.done.fdaReopened') : t('fileAccess.done.fdaOn')}</span>
      </span>
    )
  }
  if (outcome === 'copied') {
    const name = copied?.[0]?.name ?? t('fileAccess.done.fileFallback')
    return (
      <span className="fa-done">
        <Icon icon={Copy01Icon} size={13} />
        <span>{t('fileAccess.done.copied', { name })}</span>
      </span>
    )
  }
  if (outcome === 'not_applicable') {
    return (
      <span className="fa-done" data-tone="muted">
        <Icon icon={MinusSignCircleIcon} size={13} />
        <span>{t('fileAccess.done.notApplicable')}</span>
      </span>
    )
  }
  return (
    <span className="fa-done" data-tone="muted">
      <Icon icon={MinusSignCircleIcon} size={13} />
      <span>{t('fileAccess.done.declined')}</span>
    </span>
  )
}

function MiniSwitch({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        'relative ml-auto h-3.5 w-6 shrink-0 rounded-full',
        on ? 'bg-switch-on' : 'bg-track',
      )}
    >
      <span
        className={cn(
          'absolute top-0.5 size-2.5 rounded-full bg-switch-thumb shadow-xs',
          on ? 'right-0.5' : 'left-0.5',
        )}
      />
    </span>
  )
}

function FdaListPicture({ waiting }: { waiting: boolean }) {
  const { t } = useTranslation('session')
  const frame =
    'flex h-26 w-42 shrink-0 flex-col justify-center gap-1.5 rounded-card bg-subtle p-2.5 shadow-sunk'
  if (waiting) {
    return (
      <div aria-hidden className={cn(frame, 'items-center text-center text-key text-tertiary')}>
        <Spinner className="size-4" />
        <span>{t('fileAccess.step1.waitingInSettings')}</span>
      </div>
    )
  }
  const blank = <span className="size-3 shrink-0 rounded-sm bg-track" />
  return (
    <div aria-hidden className={frame}>
      <span className="flex items-center gap-1 px-0.5 text-key font-medium text-tertiary">
        <Icon icon={SquareLock02Icon} size={12} />
        <span className="truncate">{t('fileAccess.step1.pane')}</span>
      </span>
      <span className="flex h-6 min-w-0 items-center gap-1.75 rounded-lg bg-card px-1.75 text-key whitespace-nowrap shadow-tile-on">
        <BrandIcon size={12} />
        <span className="min-w-0 truncate">Kettu</span>
        <MiniSwitch on />
      </span>
      <span className="flex h-6 min-w-0 items-center gap-1.75 rounded-lg bg-card px-1.75 text-key whitespace-nowrap opacity-50 shadow-sunk">
        {blank}
        <span className="min-w-0 truncate" />
        <MiniSwitch on />
      </span>
      <span className="flex h-6 min-w-0 items-center gap-1.75 rounded-lg bg-card px-1.75 text-key whitespace-nowrap opacity-50 shadow-sunk">
        {blank}
        <span className="min-w-0 truncate" />
        <MiniSwitch on />
      </span>
    </div>
  )
}

function ReopenPicture() {
  return (
    <div
      aria-hidden
      className="flex h-26 w-42 shrink-0 items-center justify-center rounded-card bg-subtle p-2.5 shadow-sunk"
    >
      <div className="fa-reopen">
        <svg className="fa-reopen__ring" viewBox="0 0 64 64" fill="none">
          <path
            d="M52 32a20 20 0 1 1-5.86-14.14"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <path
            d="M46.5 10.5v7.5h-7.5"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <BrandIcon size={28} />
      </div>
    </div>
  )
}

function DraggableKettuTile() {
  const { t } = useTranslation('session')
  const onDragStart = (event: DragEvent<HTMLSpanElement>) => {
    event.preventDefault()
    void window.kettu.fileAccess.startAppDrag().catch(() => {})
  }
  return (
    <span
      className="fa-drag"
      draggable
      onDragStart={onDragStart}
      title={t('fileAccess.step1.dragTitle')}
    >
      <span className="fa-drag__grip" aria-hidden>
        <i />
        <i />
        <i />
        <i />
        <i />
        <i />
      </span>
      <BrandIcon size={22} />
      <span>
        <b>Kettu</b> <small>{t('fileAccess.step1.dragIntoList')}</small>
      </span>
    </span>
  )
}

function WaitingTag() {
  const { t } = useTranslation('session')
  return (
    <span className="fa-tag">
      <span className="fa-tag__dots" aria-hidden>
        <i />
        <i />
        <i />
      </span>
      <span>{t('fileAccess.waitingTag')}</span>
    </span>
  )
}

function categoryLabelKey(category: FileAccessCategory) {
  switch (category) {
    case 'other_app':
      return 'fileAccess.category.otherApp' as const
    case 'desktop':
      return 'fileAccess.category.desktop' as const
    case 'documents':
      return 'fileAccess.category.documents' as const
    case 'downloads':
      return 'fileAccess.category.downloads' as const
    case 'icloud':
      return 'fileAccess.category.icloud' as const
    case 'volumes':
      return 'fileAccess.category.volumes' as const
    case 'mail':
      return 'fileAccess.category.mail' as const
    case 'messages':
      return 'fileAccess.category.messages' as const
    case 'safari':
      return 'fileAccess.category.safari' as const
    default:
      return 'fileAccess.category.protected' as const
  }
}

function FileRow({ rawPath, homeDir }: { rawPath: string; homeDir: string }) {
  const { t } = useTranslation('session')
  const info = useMemo(() => describeFileAccessPath(rawPath, homeDir), [rawPath, homeDir])
  const categoryLabel = t(categoryLabelKey(info.category))
  const locationHead = info.appName
    ? t('fileAccess.location.appData', { app: info.appName })
    : categoryLabel
  return (
    <div className="fa-file" title={info.path}>
      <span className="fa-file__icon" aria-hidden>
        <Icon icon={info.isDirectory ? Folder01Icon : File01Icon} size={18} />
      </span>
      <span className="fa-file__text">
        <b>{info.name}</b>
        <small>
          <span>{locationHead}</span>
          {info.crumbs.length > 0 && (
            <>
              <span className="fa-file__sep">·</span>
              {info.crumbs.map((crumb, idx) => (
                <Fragment key={`${crumb}-${idx}`}>
                  {idx > 0 && <Icon icon={ArrowRight01Icon} size={10} />}
                  <span>{crumb}</span>
                </Fragment>
              ))}
            </>
          )}
        </small>
      </span>
      <span className="fa-chip">
        <Icon icon={SquareLock02Icon} size={11} />
        {categoryLabel}
      </span>
    </div>
  )
}

/** Returns true when a sibling `request_file_access` tool row already renders the settled badge. */
function hasMatchingToolRow(
  state: ThreadState,
  entry: FileAccessEntryModel,
  idxCache: { order: readonly string[]; entryId: string; idx: number } | null,
): {
  matched: boolean
  nextCache: { order: readonly string[]; entryId: string; idx: number } | null
} {
  if (entry.source !== 'tool') return { matched: false, nextCache: idxCache }
  if (entry.after) {
    const anchor = state.byId[entry.after]
    if (anchor?.kind === 'tool' && anchor.title.includes(FILE_ACCESS_TOOL)) {
      return { matched: true, nextCache: idxCache }
    }
  }
  let nextCache = idxCache
  let idx: number
  if (idxCache && idxCache.order === state.order && idxCache.entryId === entry.id) {
    idx = idxCache.idx
  } else {
    idx = state.order.indexOf(entry.id)
    nextCache = { order: state.order, entryId: entry.id, idx }
  }
  for (let i = idx - 1; i >= Math.max(0, idx - 4); i--) {
    const prev = state.byId[state.order[i]!]
    if (!prev) continue
    if (prev.kind === 'user') break
    if (prev.kind === 'tool' && prev.title.includes(FILE_ACCESS_TOOL)) {
      return { matched: true, nextCache }
    }
  }
  return { matched: false, nextCache }
}

function cardTitle(
  t: ReturnType<typeof useTranslation<'session'>>['t'],
  entry: Pick<FileAccessEntryModel, 'access' | 'paths' | 'hasDirectory'>,
  agentName: string,
): string {
  if (entry.hasDirectory) {
    return entry.access === 'write'
      ? t('fileAccess.title.editFolder', { agent: agentName })
      : t('fileAccess.title.readFolder', { agent: agentName })
  }
  if (entry.paths.length > 1) {
    return entry.access === 'write'
      ? t('fileAccess.title.editFiles', { agent: agentName })
      : t('fileAccess.title.readFiles', { agent: agentName })
  }
  return entry.access === 'write'
    ? t('fileAccess.title.editFile', { agent: agentName })
    : t('fileAccess.title.readFile', { agent: agentName })
}

/** Active permission mode display name for this session (e.g. "Full access"), or null. */
function useSessionModeName(sessionId: string): string | null {
  return useThreadsStore((s) => {
    const config = s.replicas[sessionId]?.state?.session.config
    if (!config) return null
    const mode = config.find((opt) => opt.category === 'mode')
    if (!mode || mode.type !== 'select') return null
    const current = mode.choices?.find((opt) => opt.value === mode.value)
    return current?.name ?? null
  })
}

/** Count of other non-subagent sessions currently running on this host (for Step 2 copy). */
function useOtherRunningSessionsCount(sessionId: string): number {
  return useSessionsStore((s) => {
    let count = 0
    for (const summary of Object.values(s.byId)) {
      if (summary.id === sessionId) continue
      if (summary.origin === 'subagent' || summary.archivedAt !== null) continue
      if (summary.status === 'running' || summary.status === 'awaiting_permission') count++
    }
    return count
  })
}

/**
 * macOS file access permission entry: renders either the blocking `request_file_access` flow
 * (choice -> Full Disk Access step 1 -> step 2 reopen, or single-file copy) or the quiet
 * turn-end fallback hint card when an agent hit EPERM without calling the tool.
 */
export const FileAccessEntry = memo(function FileAccessEntry({
  sessionId,
  entryId,
  agentName,
}: {
  sessionId: string
  entryId: string
  agentName: string
}) {
  const { t } = useTranslation('session')
  const entry = useEntry(sessionId, entryId, 'file_access')
  const animation = useEntryAnimation(sessionId, entryId)
  const hostId = useSessionsStore((s) => hostOfPath(s.byId[sessionId]?.projectPath ?? ''))
  const other = useOtherHost(hostId)
  const served = useWebHostStore((s) => s.host?.name ?? null)
  const here = !isWeb && hostId === null
  const modeName = useSessionModeName(sessionId)
  const otherRunning = useOtherRunningSessionsCount(sessionId)

  const orderIndexCache = useRef<{
    order: readonly string[]
    entryId: string
    idx: number
  } | null>(null)
  const hasToolRow = useThreadsStore((s) => {
    const state = s.replicas[sessionId]?.state
    if (!state || !entry || entry.outcome === null || entry.source !== 'tool') return false
    const { matched, nextCache } = hasMatchingToolRow(state, entry, orderIndexCache.current)
    orderIndexCache.current = nextCache
    return matched
  })

  const [phase, setPhase] = useState<SetupPhase>('choice')
  const [picked, setPicked] = useState<ChoiceOption>('fda')
  const [openedSettings, setOpenedSettings] = useState(false)
  const [fallbackExpanded, setFallbackExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const card = useRef<HTMLDivElement>(null)
  const blurredSinceOpen = useRef(false)

  const waitingTool = entry?.source === 'tool' && entry.outcome === null
  const activeFallbackFda =
    entry?.source === 'fallback' && entry.outcome === null && !entry.dismissed && fallbackExpanded

  useEffect(() => {
    if (waitingTool) revealWaiting(card.current)
  }, [waitingTool])

  const probeAndHandle = useCallback(
    async (promoteToStep2OnMiss: boolean) => {
      if (!entry || !here) return
      try {
        const { granted } = await host('fileAccess.probe', { sessionId, entryId: entry.id })
        if (granted) {
          if (entry.source === 'fallback') {
            const runningSend = useSettingsStore.getState().settings.general.runningSend
            await host('fileAccess.completeFallback', {
              sessionId,
              entryId: entry.id,
              runningSend,
            })
          }
          return
        }
        if (promoteToStep2OnMiss) {
          setPhase('step2')
        }
      } catch {
        // Ignore transient probe errors while polling.
      }
    },
    [entry, here, sessionId],
  )

  // Poll every 1.5s while a fallback card is expanded in Full Disk Access steps (blocking tool
  // calls already poll in the host, and focus events probe both).
  useEffect(() => {
    if (!activeFallbackFda || !openedSettings || !here) return
    const timer = window.setInterval(() => {
      void probeAndHandle(false)
    }, FILE_ACCESS_POLL_MS)
    return () => window.clearInterval(timer)
  }, [activeFallbackFda, openedSettings, here, probeAndHandle])

  // Step 2 ("Reopen Kettu") appears only after the user clicked Open System Settings, left Kettu,
  // came back to Kettu's window, and the probe still fails.
  useEffect(() => {
    if (!here || !openedSettings) return
    if (!waitingTool && !activeFallbackFda) return
    const onBlur = () => {
      blurredSinceOpen.current = true
    }
    const onFocus = () => {
      if (!blurredSinceOpen.current) return
      void probeAndHandle(phase === 'step1')
    }
    window.addEventListener('blur', onBlur)
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('focus', onFocus)
    }
  }, [here, openedSettings, waitingTool, activeFallbackFda, phase, probeAndHandle])

  if (!entry) return null

  const homeDir = inferHomeDir(entry.paths)
  const allowSingleFile = entry.access === 'read' && !entry.hasDirectory
  const where = hostId !== null ? (other?.name ?? null) : served
  const hostLabel = where ?? t('fileAccess.thisMac')

  // Settled tool card: collapsed into the `Request file access` tool row when present.
  if (entry.source === 'tool' && entry.outcome !== null) {
    if (hasToolRow) return null
    return (
      <div data-entry-id={entryId} className={cn('min-w-0', animation)}>
        <div className="flex min-h-7 items-center gap-2 text-ui text-secondary">
          <BrandIcon size={14} />
          <span className="font-medium text-foreground">{t('kettuTool.request_file_access')}</span>
          <FileAccessDoneBadge
            outcome={entry.outcome}
            reopened={entry.reopened}
            copied={entry.copied}
          />
        </div>
      </div>
    )
  }

  // Fallback card dismissed or already completed: hide it (continuation divider follows).
  if (entry.source === 'fallback' && (entry.dismissed || entry.outcome !== null)) {
    return null
  }

  const openSystemSettings = async () => {
    if (busy || !here) return
    setBusy(true)
    setError(null)
    blurredSinceOpen.current = false
    setOpenedSettings(true)
    try {
      await window.kettu.fileAccess.openSettings()
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  const pickSingleFile = async () => {
    if (busy || !here) return
    setBusy(true)
    setError(null)
    try {
      const runningSend = useSettingsStore.getState().settings.general.runningSend
      await host('fileAccess.pickFile', {
        sessionId,
        entryId: entry.id,
        path: entry.paths[0],
        runningSend,
      })
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  const decline = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      if (entry.source === 'tool') {
        await host('fileAccess.decline', { sessionId, entryId: entry.id })
      } else {
        setFallbackExpanded(false)
        setPhase('choice')
        setOpenedSettings(false)
      }
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  const reopenKettu = async () => {
    if (busy || !here) return
    setBusy(true)
    setError(null)
    try {
      await host('fileAccess.reopen', { sessionId, entryId: entry.id })
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  const dismissFallback = async () => {
    if (busy) return
    setBusy(true)
    try {
      await host('fileAccess.dismissFallback', { sessionId, entryId: entry.id })
    } catch {
      // Non-critical dismiss failure.
    } finally {
      setBusy(false)
    }
  }

  // Non-blocking turn-end fallback hint card (F9) when collapsed.
  if (entry.source === 'fallback' && !fallbackExpanded) {
    const first = describeFileAccessPath(entry.paths[0] ?? '', homeDir)
    const extraCount = Math.max(0, entry.paths.length - 1)
    const targetName =
      extraCount > 0
        ? t('fileAccess.fallback.moreFiles', { file: first.name, count: extraCount })
        : first.name
    return (
      <div data-entry-id={entryId} className={cn('min-w-0', animation)}>
        <div className="fa-hint" role="note">
          <span className="fa-hint__icon" aria-hidden>
            <Icon icon={FileLockedIcon} size={16} />
          </span>
          <span className="fa-hint__title">
            {entry.access === 'write'
              ? t('fileAccess.fallback.titleWrite', { agent: agentName, file: targetName })
              : t('fileAccess.fallback.titleRead', { agent: agentName, file: targetName })}
          </span>
          <span className="fa-hint__text">
            {here
              ? t('fileAccess.fallback.body', { agent: agentName })
              : t('fileAccess.away', { host: hostLabel })}
          </span>
          {here && (
            <span className="fa-hint__actions">
              <button
                type="button"
                className="fa-btn"
                disabled={busy}
                onClick={() => {
                  setFallbackExpanded(true)
                  setPhase('step1')
                }}
              >
                {t('fileAccess.option.fdaTitle')}
              </button>
              {allowSingleFile && (
                <button
                  type="button"
                  className="fa-btn"
                  disabled={busy}
                  onClick={() => void pickSingleFile()}
                >
                  {t('fileAccess.option.singleTitle')}
                </button>
              )}
            </span>
          )}
          <button
            type="button"
            className="fa-hint__x"
            aria-label={t('fileAccess.fallback.dismiss')}
            disabled={busy}
            onClick={() => void dismissFallback()}
          >
            <Icon icon={Cancel01Icon} size={14} />
          </button>
        </div>
        {error && (
          <p role="alert" className="ks-card-error">
            {error}
          </p>
        )}
      </div>
    )
  }

  // Choice / Step 1 / Step 2 card (F1, F2, F3, F4, F10, F11)
  const visiblePaths = entry.paths.slice(0, 3)
  const overflowCount = Math.max(0, entry.paths.length - visiblePaths.length)
  const effectivePicked: ChoiceOption = allowSingleFile ? picked : 'fda'
  const isQuiet = entry.source === 'fallback'

  const onContinue = () => {
    if (phase === 'choice') {
      if (!here) return
      if (effectivePicked === 'single' && allowSingleFile) {
        return pickSingleFile()
      }
      setPhase('step1')
      return
    }
    if (phase === 'step1') {
      return openSystemSettings()
    }
    return reopenKettu()
  }

  const approveLabel =
    phase === 'choice'
      ? t('fileAccess.actions.continue')
      : phase === 'step1'
        ? openedSettings
          ? t('fileAccess.actions.openAgain')
          : t('fileAccess.actions.openSettings')
        : t('fileAccess.actions.reopen')

  const denyLabel =
    phase === 'step2' ? t('fileAccess.actions.later') : t('fileAccess.actions.notNow')

  const preview =
    phase === 'choice' ? (
      <div className="fa-body">
        <div className="fa-files">
          {visiblePaths.map((p) => (
            <FileRow key={p} rawPath={p} homeDir={homeDir} />
          ))}
          {overflowCount > 0 && (
            <p className="fa-file__more">{t('fileAccess.morePaths', { count: overflowCount })}</p>
          )}
        </div>
        <p className="fa-why">
          {modeName ? (
            <Trans
              t={t}
              i18nKey="fileAccess.whyWithMode"
              values={{ agent: agentName, mode: modeName }}
              components={{ b: <b /> }}
            />
          ) : (
            t('fileAccess.whyGeneric', { agent: agentName })
          )}
        </p>
        {!here && (
          <div className="fa-away">
            <Icon icon={ComputerIcon} size={15} />
            <span>{t('fileAccess.away', { host: hostLabel })}</span>
          </div>
        )}
        <div ref={glideOptions} className="fa-opts" role="radiogroup">
          <button
            type="button"
            role="radio"
            className="fa-opt"
            data-answer-option={here ? '1' : undefined}
            aria-checked={here ? effectivePicked === 'fda' : false}
            data-picked={here ? (effectivePicked === 'fda' ? 'true' : 'false') : 'false'}
            disabled={!here}
            onClick={() => setPicked('fda')}
          >
            <span className="ks-dec__key fa-opt__key" aria-hidden>
              1
            </span>
            <span className="ks-dec__opt-text">
              <span className="ks-dec__opt-head">
                <span className="ks-dec__opt-label">{t('fileAccess.option.fdaTitle')}</span>
                <span className="ks-dec__rec">{t('fileAccess.option.recommended')}</span>
              </span>
              <span className="ks-dec__opt-summary">{t('fileAccess.option.fdaSummary')}</span>
            </span>
            <span className="fa-opt__radio" aria-hidden />
          </button>
          {allowSingleFile ? (
            <button
              type="button"
              role="radio"
              className="fa-opt"
              data-answer-option={here ? '2' : undefined}
              aria-checked={here ? effectivePicked === 'single' : false}
              data-picked={here ? (effectivePicked === 'single' ? 'true' : 'false') : 'false'}
              disabled={!here}
              onClick={() => setPicked('single')}
            >
              <span className="ks-dec__key fa-opt__key" aria-hidden>
                2
              </span>
              <span className="ks-dec__opt-text">
                <span className="ks-dec__opt-head">
                  <span className="ks-dec__opt-label">{t('fileAccess.option.singleTitle')}</span>
                </span>
                <span className="ks-dec__opt-summary">
                  {t('fileAccess.option.singleSummary', { agent: agentName })}
                </span>
              </span>
              <span className="fa-opt__radio" aria-hidden />
            </button>
          ) : (
            <p className="fa-note-line">{t('fileAccess.fdaRequiredNote')}</p>
          )}
        </div>
      </div>
    ) : phase === 'step1' ? (
      <div className="ks-setup__body">
        <FdaListPicture waiting={openedSettings} />
        <div className="ks-setup__steps fa-steps">
          <span className="ks-plan__label">{t('computerSetup.step', { n: 1, count: 2 })}</span>
          <h4 className="fa-step-title">{t('fileAccess.step1.title')}</h4>
          <p className="fa-step-text">
            <Trans t={t} i18nKey="fileAccess.step1.body" components={{ b: <b /> }} />
          </p>
          {openedSettings && <p className="fa-step-note">{t('fileAccess.step1.pickLaterNote')}</p>}
          <DraggableKettuTile />
          <span className="ks-setup__dots" aria-hidden>
            <span data-state="current" />
            <span />
          </span>
        </div>
      </div>
    ) : (
      <div className="ks-setup__body">
        <ReopenPicture />
        <div className="ks-setup__steps fa-steps">
          <span className="ks-plan__label">{t('computerSetup.step', { n: 2, count: 2 })}</span>
          <h4 className="fa-step-title">{t('fileAccess.step2.title')}</h4>
          <p className="fa-step-text">
            {otherRunning > 0
              ? t('fileAccess.step2.bodyWithOther', { count: otherRunning })
              : t('fileAccess.step2.body')}
          </p>
          <span className="ks-setup__dots" aria-hidden>
            <span data-state="done" />
            <span data-state="current" />
          </span>
        </div>
      </div>
    )

  return (
    <div
      ref={card}
      data-entry-id={entryId}
      data-elsewhere={here ? undefined : ''}
      className={cn('min-w-0', animation)}
    >
      <ProtectedSurface surface="permission" scope="thread" elevated>
        <div data-elsewhere={here ? undefined : ''}>
          <ApprovalCard
            className={cn('ks-setup fa-card', isQuiet && 'fa-card--quiet')}
            title={cardTitle(t, entry, agentName)}
            icon={<Icon icon={FileLockedIcon} size={15} />}
            badge={isQuiet ? undefined : <WaitingTag />}
            approveLabel={approveLabel}
            denyLabel={denyLabel}
            allowAlways={false}
            shortcuts
            status="pending"
            approveDisabled={!here || busy}
            onApprove={() => onContinue()}
            onDeny={() => void decline()}
            preview={preview}
          />
          {error && (
            <p role="alert" className="ks-card-error">
              {error}
            </p>
          )}
        </div>
      </ProtectedSurface>
    </div>
  )
})
