import { Alert02Icon, BubbleChatIcon, GlobalIcon, SparklesIcon } from '@hugeicons/core-free-icons'
import { FileQuotePreview } from './file-quote-editor'
import { useTranslation } from 'react-i18next'
import { isFullAccessMode } from '@shared/agents'
import { githubReferenceFromLink } from '@shared/git'
import { platformName } from '@shared/platform'
import type { SlashCommand } from '@shared/thread'
import { AgentDotWrap, AgentMark } from '@renderer/components/agents/agent-mark'
import { useAgentDot } from '@renderer/components/agents/use-agent-dot'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import type { FilePreviewSource } from '@renderer/features/files/file-hover-cache'
import { parseLineRangeText, shouldReadAsText } from '@renderer/features/files/file-hover-model'
import type { FileHoverPreviewKind } from '@renderer/features/files/file-hover-preview'

const FileHoverPreviewCard = lazyPart(() =>
  import('@renderer/features/files/file-hover-preview-card').then((m) => ({
    default: m.FileHoverPreviewCard,
  })),
)
import { REFERENCE_CARD_CLASS, ReferenceCard } from '@renderer/features/git/gh-reference'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { compactAgo, fileUrlPath, relativePath } from '@renderer/lib/format'
import { sessionKeyForHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { hostPlatform, isMac } from '@renderer/lib/platform'
import { useSiteDomains } from '@renderer/lib/site-domain'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { agentName as resolveAgentName } from '@renderer/stores/agents'
import type { DraftAttachment } from '@renderer/stores/attachments'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { defaultDestination } from '../link-open'
import type { Chip } from './chips'
import { commandSourceName } from './command-source'
import { useHostMentionLiveInfo } from './host-mentions'
import { MODE_GLYPH, modeLook } from './modes'
import {
  sessionMentionHost,
  useSessionMentionDeleted,
  useSessionMentionPreview,
} from './session-mentions'
import { useLevelName } from './level-name'

function SessionChipPreview({ chip }: { chip: Extract<Chip, { kind: 'session' }> }) {
  const { t } = useTranslation('composer')
  const now = useNow()
  const targetSessionId =
    sessionKeyForHost(chip.session.sessionId, sessionMentionHost(chip.session)) ??
    chip.session.sessionId
  const summary = useSessionsStore((s) => s.byId[targetSessionId])
  const deleted = useSessionMentionDeleted(chip.session)
  const clientHostId =
    summary !== undefined ? hostOfSession(summary) : sessionMentionHost(chip.session)
  const remoteHost = useOtherHost(clientHostId)
  const offline = clientHostId !== null && isAway(remoteHost?.connection ?? null)
  const computerName =
    remoteHost?.name?.trim() ||
    chip.session.hostName ||
    (clientHostId ? t('place.unknownHost') : null)
  const { turnCount, lastReply } = useSessionMentionPreview(
    targetSessionId,
    clientHostId,
    offline || deleted,
  )

  const effectiveStatus = summary?.status ?? chip.session.status
  const needsApproval =
    !offline &&
    !deleted &&
    ((summary?.permissionCount ?? 0) > 0 || summary?.attention === 'permission')
  const running =
    !offline && !deleted && (effectiveStatus === 'running' || effectiveStatus === 'starting')
  const archived = summary?.archivedAt != null

  const statusNode = deleted ? (
    <span className="text-tertiary">{t('chips.sessionDeleted')}</span>
  ) : offline ? (
    <span className="text-tertiary">{t('mentions.sessionsOffline')}</span>
  ) : needsApproval ? (
    <span className="inline-flex items-center gap-1 text-warning">
      <span aria-hidden className="size-1.5 rounded-full bg-warning" />
      <span>{t('mentions.sessionNeedsApproval')}</span>
    </span>
  ) : running ? (
    <span className="inline-flex items-center gap-1 text-success">
      <span aria-hidden className="size-1.5 rounded-full bg-success" />
      <span>{t('mentions.sessionRunning')}</span>
    </span>
  ) : archived ? (
    <span className="text-tertiary">{t('mentions.sessionsArchived')}</span>
  ) : summary ? (
    <span className="text-tertiary tabular-nums">{compactAgo(summary.updatedAt, now)}</span>
  ) : null

  return (
    <div className="flex w-76 max-w-full flex-col gap-1.75 p-2.5">
      <div className="flex items-center gap-1.75 text-small">
        <Glyph
          icon={BubbleChatIcon}
          className={cn('size-3.5 shrink-0', deleted ? 'text-tertiary' : 'text-control-on')}
        />
        <span className="min-w-0 flex-1 truncate font-medium text-primary">
          {summary?.title?.trim() || chip.session.title}
        </span>
      </div>
      {(summary || statusNode || turnCount != null) && (
        <div className="flex flex-wrap items-center gap-1.5 text-caption text-tertiary">
          {summary && (
            <span className="inline-flex items-center gap-1 text-secondary">
              <AgentMark agent={summary.agentId} size={13} hostId={clientHostId} />
              <span>{resolveAgentName(summary.agentId, clientHostId)}</span>
            </span>
          )}
          {summary && statusNode && (
            <span aria-hidden className="text-tertiary/60">
              ·
            </span>
          )}
          {statusNode}
          {turnCount != null && !deleted && (
            <>
              {(summary || statusNode) && (
                <span aria-hidden className="text-tertiary/60">
                  ·
                </span>
              )}
              <span className="tabular-nums">{t('chips.sessionTurn', { count: turnCount })}</span>
            </>
          )}
        </div>
      )}
      <div className="flex flex-col gap-0.5 text-caption text-secondary">
        <div className="truncate">
          <span className="text-tertiary">{t('chips.sessionProject')}: </span>
          <span className="font-mono">{chip.session.projectPath || t('place.noProject')}</span>
        </div>
        {computerName && (
          <div className="truncate">
            <span className="text-tertiary">{t('chips.sessionHost')}: </span>
            <span>{computerName}</span>
          </div>
        )}
      </div>
      {offline && computerName && (
        <div className="flex items-start gap-1.5 text-caption text-warning">
          <Glyph icon={Alert02Icon} className="mt-0.25 size-3.25 shrink-0" />
          <span>{t('chips.sessionOfflineWarning', { name: computerName })}</span>
        </div>
      )}
      {lastReply && !deleted && (
        <div className="line-clamp-2 rounded-lg bg-subtle px-2 py-1.5 text-hint leading-[1.45] text-secondary">
          {lastReply}
        </div>
      )}
      <div className="flex gap-3 text-caption text-tertiary">
        {!deleted && <span>{t('chips.clickToOpen')}</span>}
        <span>{t('chips.backspaceRemoves', { key: isMac ? '⌫' : 'Backspace' })}</span>
      </div>
    </div>
  )
}

function HostChipPreview({
  chip,
  hostId,
}: {
  chip: Extract<Chip, { kind: 'host' }>
  hostId?: string | null
}) {
  const { t } = useTranslation('composer')
  const live = useHostMentionLiveInfo(chip.host, hostId ?? null)
  const name = live?.name ?? chip.host.name
  const originalHostName = live?.hostName ?? chip.host.hostName ?? null
  const hostPlatform = live?.platform ?? chip.host.platform
  const status = live?.status ?? chip.host.status ?? 'online'
  const removed = live?.removed ?? false

  const statusNode = removed ? (
    <span className="text-tertiary">{t('chips.hostRemoved')}</span>
  ) : status === 'online' ? (
    <span className="inline-flex items-center gap-1 text-success">
      <span aria-hidden className="size-1.5 rounded-full bg-success" />
      <span>{t('crossHostDelegation.hostOnline')}</span>
    </span>
  ) : status === 'standby' ? (
    <span className="text-tertiary">{t('mentions.computerStandby')}</span>
  ) : status === 'connecting' ? (
    <span className="text-tertiary">{t('crossHostDelegation.hostConnecting')}</span>
  ) : (
    <span className="text-tertiary">{t('mentions.sessionsOffline')}</span>
  )

  return (
    <div className="flex w-72 max-w-full flex-col gap-1.5 p-2.5">
      <div className="flex items-center gap-2 text-small">
        <HostIcon
          platform={hostPlatform}
          className={cn('size-4 shrink-0', removed ? 'text-tertiary' : 'text-control-on')}
        />
        <span className="min-w-0 flex-1 truncate font-medium text-primary">{name}</span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 text-caption text-tertiary">
        <span className="text-secondary">{platformName(hostPlatform)}</span>
        <span aria-hidden className="text-tertiary/60">
          ·
        </span>
        {statusNode}
        {originalHostName && originalHostName !== name && (
          <>
            <span aria-hidden className="text-tertiary/60">
              ·
            </span>
            <span className="truncate font-mono">{originalHostName}</span>
          </>
        )}
      </div>
      {live && !removed && (live.projectCount > 0 || live.runningSessions > 0) && (
        <div className="flex flex-wrap items-center gap-1.5 text-caption text-secondary tabular-nums">
          {live.projectCount > 0 && (
            <span>{t('chips.hostProjectsCount', { count: live.projectCount })}</span>
          )}
          {live.projectCount > 0 && live.runningSessions > 0 && (
            <span aria-hidden className="text-tertiary/60">
              ·
            </span>
          )}
          {live.runningSessions > 0 && (
            <span>{t('chips.hostRunningCount', { count: live.runningSessions })}</span>
          )}
        </div>
      )}
      {!removed && status === 'offline' && (
        <div className="flex items-start gap-1.5 text-caption text-warning">
          <Glyph icon={Alert02Icon} className="mt-0.25 size-3.25 shrink-0" />
          <span>{t('chips.hostOfflineWarning', { name })}</span>
        </div>
      )}
      <div className="flex gap-3 text-caption text-tertiary">
        <span>{t('chips.backspaceRemoves', { key: isMac ? '⌫' : 'Backspace' })}</span>
      </div>
    </div>
  )
}

function ModelChipPreview({
  chip,
  hostId,
}: {
  chip: Extract<Chip, { kind: 'model' }>
  hostId?: string | null
}) {
  const levelName = useLevelName()
  const { t } = useTranslation('composer')
  const targetHostId =
    chip.model.clientHostId !== undefined ? chip.model.clientHostId : (hostId ?? null)
  const dot = useAgentDot(chip.model.agentId, targetHostId)
  const modeId = chip.model.mode ?? null
  const modeLabel = chip.model.modeLabel ?? modeId
  const look = modeId ? modeLook(modeId, chip.model.agentId) : null
  const modeIsFull = Boolean(
    modeId && (look === 'full' || isFullAccessMode(modeId, chip.model.agentId)),
  )
  return (
    <div className="flex w-76 max-w-full flex-col gap-1.5 p-2.5">
      <div className="flex items-center gap-2 text-small">
        <AgentDotWrap color={dot} size={16}>
          <AgentMark agent={chip.model.agentId} size={16} hostId={targetHostId} />
        </AgentDotWrap>
        <span className="min-w-0 flex-1 truncate font-medium text-primary">
          {chip.model.agentName} · {chip.model.modelName}
        </span>
      </div>
      <div className="flex flex-col gap-0.5 text-caption text-secondary">
        {chip.model.hostName && (
          <div className="flex items-center gap-1 truncate">
            <span className="text-tertiary">{t('chips.modelTargetHost')}: </span>
            <HostIcon
              platform={chip.model.hostPlatform ?? 'linux'}
              className="size-3 shrink-0 text-icon"
            />
            <span className="truncate">{chip.model.hostName}</span>
          </div>
        )}
        <div className="truncate">
          <span className="text-tertiary">{t('chips.modelTargetId')}: </span>
          <span className="font-mono">{chip.model.modelId}</span>
        </div>
        {chip.model.providerName && (
          <div className="truncate">
            <span className="text-tertiary">{t('chips.modelProvider')}: </span>
            <span>{chip.model.providerName}</span>
          </div>
        )}
        {(chip.model.effortLabel || chip.model.effort) && (
          <div className="truncate">
            <span className="text-tertiary">{t('controls.effort')}: </span>
            <span>
              {levelName(chip.model.effort ?? chip.model.effortLabel ?? '', chip.model.effortLabel)}
            </span>
          </div>
        )}
        {modeId && modeLabel && look && (
          <div className="flex items-center gap-1 truncate">
            <span className="text-tertiary">{t('controls.permissionMode')}: </span>
            <Glyph
              icon={MODE_GLYPH[look]}
              className={cn('size-3 shrink-0', modeIsFull ? 'text-danger' : 'text-icon')}
            />
            <span className={cn(modeIsFull && 'font-medium text-danger')}>{modeLabel}</span>
          </div>
        )}
      </div>
      <div className="flex gap-3 text-caption text-tertiary">
        <span>{t('chips.modelClickToEdit')}</span>
        <span>{t('chips.backspaceRemoves', { key: isMac ? '⌫' : 'Backspace' })}</span>
      </div>
    </div>
  )
}

/** What a chip sends, on hover: scrollable code/image preview, a folder notice, or a link card. */
export function ChipPreview({
  chip,
  item,
  commands,
  agentName,
  sessionId,
  projectPath,
  hostId,
  inSession,
  onOpen,
  onSwitch,
  onEditQuote,
}: {
  chip: Chip
  item: DraftAttachment | undefined
  commands?: readonly SlashCommand[]
  agentName?: string
  sessionId?: string | null
  projectPath: string | null
  hostId?: string | null
  /** A session's composer, whose links may open in its page in Kettu's browser. */
  inSession: boolean
  /** Opens the referenced file/image from the scrollable preview card's header action. */
  onOpen?: (() => void) | null
  /** Has a side chat's quote hold its summary or the whole of it. */
  onSwitch?: (id: string) => void
  onEditQuote?: (id: string) => void
}) {
  const { t } = useTranslation('composer')
  const thread = useSettingsStore((s) => s.settings.thread)
  useSiteDomains()
  if (chip.kind === 'command') return null
  if (chip.kind === 'quote') {
    const { side, file } = chip.quote
    if (file)
      return (
        <FileQuotePreview
          file={file}
          text={chip.quote.text}
          onOpen={onOpen}
          onEdit={onEditQuote ? () => onEditQuote(chip.quote.id) : undefined}
        />
      )
    const canJump = Boolean((chip.quote.entryId || side) && onOpen)
    return (
      <div className="w-85 max-w-full px-3 py-2.5">
        <div className="mb-1.5 flex items-center justify-between gap-3 text-caption text-tertiary">
          <span className="min-w-0 truncate">
            {side
              ? chip.label
              : chip.quote.turnNumber != null
                ? t('chips.quotedTurn', { turn: chip.quote.turnNumber })
                : t('chips.quotedText')}
          </span>
          {side?.other && onSwitch && (
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onSwitch(chip.quote.id)}
              className="ml-auto shrink-0 cursor-pointer text-caption text-tertiary transition-colors hover:text-primary"
            >
              {side.what === 'whole' ? t('chips.side.useSummary') : t('chips.side.useWhole')}
            </button>
          )}
          {canJump && (
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onOpen?.()}
              className="shrink-0 cursor-pointer text-caption text-tertiary transition-colors hover:text-primary"
            >
              {side ? t('chips.side.open') : t('chips.clickToJump')}
            </button>
          )}
        </div>
        <blockquote className="max-h-60 overflow-y-auto border-l-2 border-strong pl-2 text-hint leading-[1.55] whitespace-pre-wrap break-words text-primary">
          {chip.quote.text}
        </blockquote>
      </div>
    )
  }
  if (chip.kind === 'session') {
    return <SessionChipPreview chip={chip} />
  }
  if (chip.kind === 'host') {
    return <HostChipPreview chip={chip} hostId={hostId} />
  }
  if (chip.kind === 'model') {
    return <ModelChipPreview chip={chip} hostId={hostId} />
  }
  if (chip.kind === 'bot' && chip.bot) {
    return (
      <div className="flex w-72 max-w-full flex-col gap-1.5 p-2.5">
        <div className="flex items-center gap-2 text-small">
          <BotAvatar avatar={chip.bot.avatar} name={chip.bot.name} botId={chip.bot.id} size={24} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate font-medium text-primary">{chip.bot.name}</span>
              <span className="shrink-0 font-mono text-caption text-tertiary">
                @{chip.bot.handle}
              </span>
            </div>
          </div>
        </div>
        {chip.bot.description && (
          <div className="line-clamp-2 text-hint text-secondary">{chip.bot.description}</div>
        )}
        <div className="flex gap-3 text-caption text-tertiary">
          <span>{t('chips.clickToOpen')}</span>
          <span>{t('chips.backspaceRemoves', { key: isMac ? '⌫' : 'Backspace' })}</span>
        </div>
      </div>
    )
  }
  if (chip.kind === 'skill') {
    const entry = commands?.find((c) => c.name === chip.name)
    const source = commandSourceName(entry?.source, t) ?? agentName
    return (
      <div className="flex w-75 max-w-full flex-col gap-1.5 p-2.5">
        <div className="flex items-center gap-1.75 text-small">
          <Glyph icon={SparklesIcon} className="size-3.5 shrink-0 text-control-on" />
          <span className="min-w-0 flex-1 truncate font-medium text-primary">
            <span className="text-tertiary">/</span>
            {chip.name}
          </span>
          {source && <span className="shrink-0 text-caption text-tertiary">{source}</span>}
        </div>
        {entry?.description && <div className="text-hint text-secondary">{entry.description}</div>}
        <div className="text-caption text-tertiary">
          {t('chips.backspaceRemoves', { key: isMac ? '⌫' : 'Backspace' })}
        </div>
      </div>
    )
  }
  if (chip.kind === 'link') {
    const reference = githubReferenceFromLink(chip.url)
    if (reference) {
      const targetHost = hostId ?? (projectPath ? hostOfPath(projectPath) : null)
      return (
        <div className={cn(REFERENCE_CARD_CLASS, 'max-w-full')}>
          <ReferenceCard reference={reference} hostId={targetHost} />
        </div>
      )
    }
    return (
      <div className="flex w-75 max-w-full flex-col gap-2 p-3">
        <div className="flex min-w-0 items-center gap-1.75 text-small text-tertiary">
          <Glyph icon={GlobalIcon} className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">
            <b className="font-semibold text-primary">{chip.host}</b>
            {chip.path}
          </span>
        </div>
        <div className="text-hint break-all text-secondary">{chip.url}</div>
        <div className="flex gap-3 text-caption text-tertiary">
          <span>
            {defaultDestination(chip.url, thread, { session: inSession }) === 'session'
              ? t('chips.opensInSession')
              : t('chips.opensInBrowser')}
          </span>
          <span>{t('chips.sentAsLink')}</span>
        </div>
      </div>
    )
  }
  const path =
    chip.path ??
    (item?.attachment?.uri && projectPath
      ? relativePath(fileUrlPath(item.attachment.uri, hostPlatform()) ?? '', projectPath).replace(
          /\\/g,
          '/',
        )
      : chip.label)
  const range = parseLineRangeText(chip.lines)
  const kind: FileHoverPreviewKind = chip.missing
    ? 'missing'
    : chip.kind === 'folder'
      ? 'folder'
      : chip.kind === 'image'
        ? 'image'
        : 'file'
  const isAbs = /^(?:\/|[a-z]:[\\/])/i.test(path)
  const canRead =
    !chip.missing &&
    kind !== 'folder' &&
    !(kind === 'image' && (item?.thumb || chip.thumb)) &&
    (isAbs || (!!projectPath && (!!chip.path || !!item?.attachment?.uri)))
  const source: FilePreviewSource | null = !canRead
    ? null
    : isAbs
      ? sessionId
        ? { kind: 'agent', sessionId, path }
        : null
      : projectPath
        ? { kind: 'project', projectPath, path, asText: shouldReadAsText(path, range) }
        : null
  return (
    <PartBoundary>
      <FileHoverPreviewCard
        source={source}
        path={path}
        range={range}
        kind={kind}
        thumb={item?.thumb ?? chip.thumb ?? null}
        size={item?.size ?? null}
        missingMessage={item?.error ?? null}
        onOpen={!chip.missing && kind !== 'folder' ? (onOpen ?? null) : null}
      />
    </PartBoundary>
  )
}
