import { BubbleChatIcon, GlobalIcon, SparklesIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isFullAccessMode } from '@shared/agents'
import { githubReferenceFromLink } from '@shared/git'
import type { SlashCommand } from '@shared/thread'
import { AgentDotWrap, AgentMark } from '@renderer/components/agents/agent-mark'
import { useAgentDot } from '@renderer/components/agents/use-agent-dot'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import type { FilePreviewSource } from '@renderer/features/files/file-hover-cache'
import { parseLineRangeText, shouldReadAsText } from '@renderer/features/files/file-hover-model'
import {
  FileHoverPreviewCard,
  type FileHoverPreviewKind,
} from '@renderer/features/files/file-hover-preview'
import { REFERENCE_CARD_CLASS, ReferenceCard } from '@renderer/features/git/gh-reference'
import { Glyph } from '@renderer/features/shell/glyph'
import { fileUrlPath, relativePath } from '@renderer/lib/format'
import { hostOfPath } from '@renderer/lib/host-paths'
import { hostPlatform, isMac } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import type { DraftAttachment } from '@renderer/stores/attachments'
import { useSettingsStore } from '@renderer/stores/settings'
import { defaultDestination } from '../link-open'
import type { Chip } from './chips'
import { commandSourceName } from './command-source'
import { MODE_GLYPH, modeLook } from './modes'

function ModelChipPreview({
  chip,
  hostId,
}: {
  chip: Extract<Chip, { kind: 'model' }>
  hostId?: string | null
}) {
  const { t } = useTranslation('composer')
  const dot = useAgentDot(chip.model.agentId, hostId)
  const modeId = chip.model.mode ?? null
  const modeLabel = chip.model.modeLabel ?? modeId
  const look = modeId ? modeLook(modeId) : null
  const modeIsFull = Boolean(modeId && (look === 'full' || isFullAccessMode(modeId)))
  return (
    <div className="flex w-76 max-w-full flex-col gap-1.5 p-2.5">
      <div className="flex items-center gap-2 text-small">
        <AgentDotWrap color={dot} size={16}>
          <AgentMark agent={chip.model.agentId} size={16} hostId={hostId} />
        </AgentDotWrap>
        <span className="min-w-0 flex-1 truncate font-medium text-primary">
          {chip.model.agentName} · {chip.model.modelName}
        </span>
      </div>
      <div className="flex flex-col gap-0.5 text-caption text-secondary">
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
            <span>{chip.model.effortLabel ?? chip.model.effort}</span>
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
}) {
  const { t } = useTranslation('composer')
  const thread = useSettingsStore((s) => s.settings.thread)
  if (chip.kind === 'command') return null
  if (chip.kind === 'quote') {
    const canJump = Boolean(chip.quote.entryId && onOpen)
    return (
      <div className="w-85 max-w-full px-3 py-2.5">
        <div className="mb-1.5 flex items-center justify-between gap-3 text-caption text-tertiary">
          <span className="min-w-0 truncate">
            {chip.quote.turnNumber != null
              ? t('chips.quotedTurn', { turn: chip.quote.turnNumber })
              : t('chips.quotedText')}
          </span>
          {canJump && (
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onOpen?.()}
              className="shrink-0 cursor-pointer text-caption text-tertiary transition-colors hover:text-primary"
            >
              {t('chips.clickToJump')}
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
    return (
      <div className="flex w-76 max-w-full flex-col gap-1.5 p-2.5">
        <div className="flex items-center gap-1.75 text-small">
          <Glyph icon={BubbleChatIcon} className="size-3.5 shrink-0 text-control-on" />
          <span className="min-w-0 flex-1 truncate font-medium text-primary">
            {chip.session.title}
          </span>
        </div>
        <div className="flex flex-col gap-0.5 text-caption text-secondary">
          <div className="truncate">
            <span className="text-tertiary">{t('chips.sessionProject')}: </span>
            <span className="font-mono">{chip.session.projectPath}</span>
          </div>
          {chip.session.hostName && (
            <div className="truncate">
              <span className="text-tertiary">{t('chips.sessionHost')}: </span>
              <span>{chip.session.hostName}</span>
            </div>
          )}
          <div className="truncate">
            <span className="text-tertiary">{t('chips.sessionId')}: </span>
            <span className="font-mono">{chip.session.sessionId}</span>
          </div>
        </div>
        <div className="flex gap-3 text-caption text-tertiary">
          <span>{t('chips.clickToOpen')}</span>
          <span>{t('chips.backspaceRemoves', { key: isMac ? '⌫' : 'Backspace' })}</span>
        </div>
      </div>
    )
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
  )
}
