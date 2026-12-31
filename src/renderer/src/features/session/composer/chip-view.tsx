import { useContext, useEffect, useLayoutEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Alert02Icon,
  BrowserIcon,
  BubbleChatIcon,
  Chatting01Icon,
  Cancel01Icon,
  ComputerTerminal01Icon,
  SmartPhone01Icon,
  GlobalIcon,
  PlugSocketIcon,
  Comment01Icon,
  QuoteDownIcon,
  SparklesIcon,
} from '@hugeicons/core-free-icons'
import { isFullAccessMode } from '@shared/agents'
import { isSameSessionProject } from '@shared/bot-session-mentions'
import { githubReferenceFromLink, type GitHubReference } from '@shared/git'
import { AgentDotWrap, AgentMark } from '@renderer/components/agents/agent-mark'
import { useAgentDot } from '@renderer/components/agents/use-agent-dot'
import { originIn } from '@renderer/features/agents/model-origins'
import { ModelParts } from '@renderer/features/agents/model-words'
import { SiteIconImage } from '@renderer/components/site-icon-image'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { ProjectPathContext } from '@renderer/features/files/file-refs'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { ReferenceIcon, RepositoryReferenceIcon } from '@renderer/features/git/gh-reference'
import {
  GitHostContext,
  referenceTitleOf,
  shortReference,
  useGitHostId,
  useProjectRepository,
  useReferenceData,
} from '@renderer/features/git/gh-reference-data'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { sessionKeyForHost } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { loadReference, referenceSummaryOf, useGitStore } from '@renderer/stores/git'
import { findProjectForPath, useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { loadSiteIcons, useSiteIcon } from '@renderer/stores/site-icons'
import { shortLinkPath, type Chip } from './chips'
import { useHostMentionLiveInfo } from './host-mentions'
import { MODE_GLYPH, modeLook } from './modes'
import { sessionMentionHost, useSessionMentionDeleted } from './session-mentions'
import { useLevelName } from './level-name'
import { Glyph } from '@renderer/features/shell/glyph'

/** How a chip stands: as typed, under the pointer, chosen in the text, or naming what is gone. */
export type ChipState = 'default' | 'selected'

/**
 * A chip as the composer and the thread draw it: raised in the card's white with an icon that
 * says what it is, 24 px high in the composer and 22 px in a sent message (`surface`), whose
 * lines are tighter. A command is no box: text in the control blue, without an icon, unless it
 * stacks with others, when each is a capsule of its own to remove.
 */
export function ChipView({
  chip,
  state = 'default',
  surface = false,
  className,
}: {
  chip: Chip
  state?: ChipState
  surface?: boolean
  className?: string
}) {
  const composerHostId = useGitHostId()
  const sessionDeleted = useSessionMentionDeleted(
    !surface && chip.kind === 'session' ? chip.session : null,
  )
  const hostLive = useHostMentionLiveInfo(
    !surface && chip.kind === 'host' ? chip.host : null,
    composerHostId,
  )
  const missing =
    chip.kind === 'session'
      ? sessionDeleted
      : chip.kind === 'host'
        ? Boolean(hostLive?.removed)
        : chip.kind !== 'command' &&
          chip.kind !== 'skill' &&
          chip.kind !== 'link' &&
          chip.kind !== 'quote' &&
          chip.kind !== 'model' &&
          !!chip.missing
  return (
    <span
      data-chip={chip.kind}
      className={cn(
        // Use a 20 px line-height inside the 22/24 px chip so `truncate` (`overflow: hidden`) never
        // clips glyph descenders (`g`, `j`, `p`, `q`, `y`) or taller CJK fallback metrics.
        // `align-middle` centers the margin box on the parent's x-height midpoint, which sits ~1 px
        // below CJK and Latin cap optical center. `mb-0.5` lifts the pill 1 px inside layout
        // instead of shifting it out of the line box with `-top-px`, so `Clamp` (`overflow-hidden`)
        // never clips the top edge and inset hairlines keep all four strokes inside the box.
        'relative inline-flex items-center align-middle text-ui leading-5 whitespace-nowrap text-primary transition-[background-color,border-color,box-shadow] duration-(--duration-fast)',
        !surface && chip.kind === 'file' && !missing && 'cursor-pointer',
        chip.kind === 'command' && !chip.stackable
          ? 'max-w-65 gap-1.25 font-medium text-control-on'
          : chip.kind === 'quote'
            ? cn(
                'mx-0.5 mb-0.5 h-6 max-w-62 gap-1.25 rounded-md border pr-1.25 pl-1.75 text-[calc(12.5px*var(--ui-scale))] leading-5',
                chip.quote.entryId || chip.quote.side || chip.quote.file
                  ? 'cursor-pointer'
                  : 'cursor-default',
                state === 'selected'
                  ? 'border-transparent bg-[color-mix(in_srgb,var(--control-on)_6%,var(--bg-subtle))] shadow-[inset_0_0_0_1.5px_var(--control-on)]'
                  : 'border-default bg-subtle hover:border-strong hover:bg-hover',
              )
            : cn(
                'mx-0.5 mb-0.5 gap-1.5 rounded-[7px]',
                chip.kind === 'model' ? 'max-w-120 pr-1.5 pl-1.25' : 'max-w-80',
                chip.kind === 'bot'
                  ? 'pr-2 pl-1'
                  : chip.kind === 'model'
                    ? ''
                    : chip.kind === 'command'
                      ? 'pr-1.25 pl-2'
                      : 'pr-2 pl-1.5',
                surface ? 'h-5.5' : 'h-6',
                missing
                  ? 'text-tertiary outline-1 -outline-offset-1 outline-border-strong outline-dashed'
                  : state === 'selected'
                    ? 'bg-[color-mix(in_srgb,var(--control-on)_6%,var(--bg-raised))] shadow-[inset_0_0_0_1.5px_var(--control-on)]'
                    : chip.kind === 'bot' ||
                        chip.kind === 'session' ||
                        chip.kind === 'model' ||
                        chip.kind === 'host'
                      ? 'bg-[color-mix(in_srgb,var(--control-on)_9%,var(--bg-raised))] shadow-[inset_0_0_0_0.5px_color-mix(in_srgb,var(--control-on)_34%,var(--border-default)),var(--elevation-raised)] hover:shadow-[inset_0_0_0_0.5px_color-mix(in_srgb,var(--control-on)_52%,var(--border-strong)),var(--elevation-raised)]'
                      : chip.kind === 'skill' || chip.kind === 'command'
                        ? 'bg-[color-mix(in_srgb,var(--control-on)_6%,var(--bg-raised))] shadow-[inset_0_0_0_0.5px_color-mix(in_srgb,var(--control-on)_28%,var(--border-default)),var(--elevation-raised)] hover:shadow-[inset_0_0_0_0.5px_color-mix(in_srgb,var(--control-on)_45%,var(--border-strong)),var(--elevation-raised)]'
                        : 'bg-raised shadow-[inset_0_0_0_0.5px_var(--border-default),var(--elevation-raised)] hover:shadow-[inset_0_0_0_0.5px_var(--border-strong),var(--elevation-raised)]',
              ),
        className,
      )}
    >
      <ChipBody chip={chip} missing={missing} surface={surface} />
    </span>
  )
}

/** The site's icon where Kettu's browser recorded one, which is never fetched for a chip. */
function SiteIcon({ url }: { url: string }) {
  const icon = useSiteIcon(url)
  useEffect(loadSiteIcons, [])
  if (!icon) return <Glyph icon={GlobalIcon} className="size-3.5 shrink-0 text-tertiary" />
  return <SiteIconImage src={icon} className="size-3.5 shrink-0 rounded-sm object-contain" />
}

/** A GitHub issue, pull request, or stack as the thread's reference: its state, number and title. */
function ReferenceBody({ reference }: { reference: GitHubReference }) {
  const { t } = useTranslation('git')
  const hostId = useGitHostId()
  const { data } = useReferenceData(reference, hostId)
  const summary = useGitStore((s) =>
    data ? undefined : referenceSummaryOf(s, hostId, reference.url),
  )
  const repo = useProjectRepository()
  useEffect(() => loadReference(reference, false, hostId), [reference, hostId])
  const title = referenceTitleOf(data, t) ?? summary?.title ?? null
  return (
    <>
      {data || !summary ? (
        <ReferenceIcon kind={reference.kind} data={data} size={14} />
      ) : (
        <RepositoryReferenceIcon item={summary} size={14} />
      )}
      <span className="min-w-0 truncate">
        <span className="font-medium">{shortReference(reference, repo)}</span>
        {title && <span className="ml-1.5 text-tertiary">{title}</span>}
      </span>
    </>
  )
}

function LinkBody({ chip }: { chip: Extract<Chip, { kind: 'link' }> }) {
  const reference = useMemo(() => githubReferenceFromLink(chip.url), [chip.url])
  if (reference) return <ReferenceBody reference={reference} />
  return (
    <>
      {chip.local ? (
        <span className="grid size-3.5 shrink-0 place-items-center rounded-sm bg-control-on-tint text-control-on">
          <Glyph icon={BrowserIcon} className="size-2.25" />
        </span>
      ) : (
        <SiteIcon url={chip.url} />
      )}
      <span className="min-w-0 truncate">
        <span className="font-medium">{chip.host}</span>
        <span className="text-secondary">{shortLinkPath(chip.host, chip.path)}</span>
      </span>
    </>
  )
}

function QuoteBody({ chip }: { chip: Extract<Chip, { kind: 'quote' }> }) {
  const { t } = useTranslation('composer')
  return (
    <>
      <Glyph
        icon={
          chip.quote.file?.comment
            ? Comment01Icon
            : chip.quote.side
              ? Chatting01Icon
              : QuoteDownIcon
        }
        className="size-3 shrink-0 text-tertiary"
      />
      <span className="min-w-0 truncate">{chip.label}</span>
      <button
        type="button"
        tabIndex={-1}
        data-chip-remove=""
        aria-label={t('chips.removeQuote')}
        className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-tertiary transition-colors hover:bg-selected hover:text-primary"
      >
        <Glyph icon={Cancel01Icon} className="size-2.75" />
      </button>
    </>
  )
}

function StackedCommandBody({ name }: { name: string }) {
  const { t } = useTranslation('composer')
  return (
    <>
      <span className="min-w-0 truncate font-medium text-control-on">
        <span className="text-control-on/55">/</span>
        {name}
      </span>
      <button
        type="button"
        tabIndex={-1}
        data-chip-remove=""
        aria-label={t('chips.removeCommand', { name })}
        className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-tertiary transition-colors hover:bg-selected hover:text-primary"
      >
        <Glyph icon={Cancel01Icon} className="size-2.75" />
      </button>
    </>
  )
}

function SessionBody({
  chip,
  missing,
  surface,
}: {
  chip: Extract<Chip, { kind: 'session' }>
  missing: boolean
  surface: boolean
}) {
  const { t } = useTranslation('composer')
  const currentProjectPath = useContext(ProjectPathContext)
  const projects = useProjectsStore((s) => (currentProjectPath ? s.projects : null))
  const liveSessionId = sessionKeyForHost(chip.session.sessionId, sessionMentionHost(chip.session))
  const liveSummary = useSessionsStore((s) => (liveSessionId ? s.byId[liveSessionId] : undefined))

  const showProject = useMemo(() => {
    if (!chip.session.projectName) return false
    if (!currentProjectPath) return true
    const currentOwner =
      findProjectForPath(projects ?? [], currentProjectPath)?.path ?? currentProjectPath
    const currentHostId = hostOfPath(currentOwner)
    const currentRawPath = hostPath(currentOwner)
    const chipHostId =
      chip.session.clientHostId !== undefined
        ? chip.session.clientHostId
        : liveSummary
          ? hostOfPath(liveSummary.projectPath)
          : chip.session.hostId
    const chipRawPath = liveSummary ? hostPath(liveSummary.projectPath) : chip.session.projectPath
    const chipOwnerPath = liveSummary?.projectOwner ? hostPath(liveSummary.projectOwner) : null
    const platform = /^[A-Za-z]:[\\/]|^\\\\/.test(chipRawPath || currentRawPath) ? 'win32' : 'linux'
    return !isSameSessionProject(
      {
        clientHostId: chipHostId,
        projectPath: chipRawPath,
        projectOwnerPath: chipOwnerPath,
        platform,
        scratch: liveSummary?.scratch ?? chipRawPath === '',
      },
      currentHostId,
      currentRawPath,
      platform,
    )
  }, [chip.session, currentProjectPath, liveSummary, projects])

  return (
    <>
      <Glyph
        icon={BubbleChatIcon}
        className={cn('size-3.25 shrink-0', missing ? 'text-tertiary' : 'text-control-on')}
      />
      <span
        className={cn('min-w-0 truncate font-medium', missing ? 'text-tertiary' : 'text-primary')}
      >
        {chip.label}
      </span>
      {showProject && (
        <span className="max-w-24 shrink-0 truncate text-caption text-tertiary">
          {chip.session.projectName}
        </span>
      )}
      {!surface && (
        <button
          type="button"
          tabIndex={-1}
          data-chip-remove=""
          aria-label={t('chips.removeSession')}
          className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-tertiary transition-colors hover:bg-selected hover:text-primary"
        >
          <Glyph icon={Cancel01Icon} className="size-2.75" />
        </button>
      )}
    </>
  )
}

function HostBody({
  chip,
  missing,
  surface,
}: {
  chip: Extract<Chip, { kind: 'host' }>
  missing: boolean
  surface: boolean
}) {
  const { t } = useTranslation('composer')
  const composerHostId = useGitHostId()
  const live = useHostMentionLiveInfo(chip.host, composerHostId)
  const displayName = live?.name ?? chip.host.name
  const displayPlatform = live?.platform ?? chip.host.platform
  const offline = !missing && live?.status === 'offline'

  return (
    <>
      <HostIcon
        platform={displayPlatform}
        className={cn(
          'size-3.25 shrink-0',
          missing || offline ? 'text-tertiary' : 'text-control-on',
        )}
      />
      <span
        className={cn(
          'min-w-0 truncate font-medium',
          missing ? 'text-tertiary' : offline ? 'text-secondary' : 'text-primary',
        )}
      >
        {displayName}
      </span>
      {!surface && (
        <button
          type="button"
          tabIndex={-1}
          data-chip-remove=""
          aria-label={t('chips.removeHost')}
          className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-tertiary transition-colors hover:bg-selected hover:text-primary"
        >
          <Glyph icon={Cancel01Icon} className="size-2.75" />
        </button>
      )}
    </>
  )
}

function ModelBody({
  chip,
  surface,
}: {
  chip: Extract<Chip, { kind: 'model' }>
  surface: boolean
}) {
  const composerHostId = useGitHostId()
  const targetHostId =
    chip.model.clientHostId !== undefined ? chip.model.clientHostId : composerHostId
  const dot = useAgentDot(chip.model.agentId, targetHostId)
  const modeId = chip.model.mode ?? null
  const modeLabel = chip.model.modeLabel ?? modeId
  const look = modeId ? modeLook(modeId, chip.model.agentId) : null
  const modeIsFull = Boolean(
    modeId && (look === 'full' || isFullAccessMode(modeId, chip.model.agentId)),
  )
  const levelName = useLevelName()
  const effort = chip.model.effort ?? chip.model.effortLabel
  const effortLabel = effort ? levelName(effort, chip.model.effortLabel) : null

  return (
    <>
      <span
        data-chip-part="model"
        className={cn('inline-flex min-w-0 items-center gap-1.25', !surface && 'cursor-pointer')}
      >
        {chip.model.hostName && (
          <>
            <HostIcon
              platform={chip.model.hostPlatform ?? 'linux'}
              className="size-3 shrink-0 text-tertiary"
            />
            <span className="max-w-24 shrink-0 truncate text-small font-medium text-secondary">
              {chip.model.hostName}
            </span>
            <span aria-hidden className="shrink-0 text-tertiary">
              ·
            </span>
          </>
        )}
        <AgentDotWrap color={dot} size={surface ? 13 : 14}>
          <AgentMark agent={chip.model.agentId} size={surface ? 13 : 14} hostId={targetHostId} />
        </AgentDotWrap>
        <span className="max-w-28 shrink-0 truncate text-small font-medium text-secondary">
          {chip.model.agentName}
        </span>
        <span aria-hidden className="shrink-0 text-tertiary">
          ·
        </span>
        <ModelParts
          model={
            <span className="min-w-0 truncate font-medium text-control-on">
              {chip.model.modelName}
            </span>
          }
          effort={
            effortLabel && <span className="shrink-0 text-small text-secondary">{effortLabel}</span>
          }
          origin={chip.model.providerName ? originIn(chip.model.providerName) : null}
          originClass="text-small"
        />
      </span>
      {modeId && modeLabel && look && (
        <>
          <span aria-hidden className="h-3 w-px shrink-0 bg-border-default" />
          <span
            data-chip-part="mode"
            className={cn(
              'inline-flex shrink-0 items-center gap-1 rounded-sm px-1 py-0.25 text-caption font-medium transition-colors',
              !surface && 'cursor-pointer hover:bg-hover',
              modeIsFull ? 'text-danger' : 'text-secondary',
            )}
          >
            <Glyph icon={MODE_GLYPH[look]} className="size-3 shrink-0" />
            <span className="max-w-22 truncate">{modeLabel}</span>
          </span>
        </>
      )}
    </>
  )
}

function ChipBody({ chip, missing, surface }: { chip: Chip; missing: boolean; surface: boolean }) {
  if (chip.kind === 'quote') return <QuoteBody chip={chip} />
  if (chip.kind === 'session')
    return <SessionBody chip={chip} missing={missing} surface={surface} />
  if (chip.kind === 'host') return <HostBody chip={chip} missing={missing} surface={surface} />
  if (chip.kind === 'model') return <ModelBody chip={chip} surface={surface} />
  if (chip.kind === 'command') {
    if (chip.stackable) return <StackedCommandBody name={chip.name} />
    return (
      <span>
        <span className="text-control-on/55">/</span>
        {chip.name}
      </span>
    )
  }
  if (chip.kind === 'skill') {
    return (
      <>
        <Glyph icon={SparklesIcon} className="size-3.25 shrink-0 text-control-on" />
        <span className="min-w-0 truncate font-medium text-primary">{chip.name}</span>
      </>
    )
  }
  if (chip.kind === 'bot' && chip.bot) {
    return (
      <>
        <BotAvatar
          avatar={chip.bot.avatar}
          name={chip.bot.name}
          botId={chip.bot.id}
          size={surface ? 14 : 16}
        />
        <span className="min-w-0 truncate font-medium text-primary">{chip.bot.name}</span>
      </>
    )
  }
  if (chip.kind === 'link') return <LinkBody chip={chip} />
  if (chip.kind === 'plugin') {
    return (
      <>
        <Glyph icon={PlugSocketIcon} className="size-3.25 shrink-0 text-tertiary" />
        <span className="min-w-0 truncate">
          <span className="font-medium">{chip.label}</span>
          {chip.name && chip.name !== chip.label && (
            <span className="ml-1.5 text-tertiary">{chip.name}</span>
          )}
        </span>
      </>
    )
  }
  return (
    <>
      {missing ? (
        <Glyph icon={Alert02Icon} className="size-3.25 shrink-0 text-warning" />
      ) : chip.kind === 'image' && chip.thumb ? (
        <img
          src={chip.thumb}
          alt=""
          draggable={false}
          className="size-4 shrink-0 rounded-[3px] object-cover shadow-[inset_0_0_0_0.5px_var(--border-default)]"
        />
      ) : chip.kind === 'folder' ? (
        <FileTypeIcon
          path={(chip.path ?? chip.label).replace(/\/+$/, '')}
          folder
          className="size-3.5 shrink-0"
        />
      ) : chip.kind === 'terminal' ? (
        <Glyph icon={ComputerTerminal01Icon} className="size-3.25 shrink-0 text-tertiary" />
      ) : chip.kind === 'page' ? (
        <Glyph icon={GlobalIcon} className="size-3.25 shrink-0 text-tertiary" />
      ) : chip.kind === 'device' ? (
        <Glyph icon={SmartPhone01Icon} className="size-3.25 shrink-0 text-tertiary" />
      ) : (
        <FileTypeIcon path={chip.path ?? chip.label} className="size-3.5 shrink-0" />
      )}
      <span className={cn('min-w-0 truncate', missing && 'line-through decoration-border-strong')}>
        {chip.label}
      </span>
      {chip.lines && <span className="shrink-0 text-tertiary">:{chip.lines}</span>}
    </>
  )
}

/**
 * A chip drawn into the editor, which measures again once React has put it on the page. It is
 * a React root of its own, so it is told the project a GitHub reference is short for.
 */
export function RenderedChip({
  chip,
  state,
  projectPath,
  hostId,
  onRendered,
}: {
  chip: Chip
  state: ChipState
  projectPath: string | null
  hostId?: string | null
  onRendered: () => void
}) {
  useLayoutEffect(onRendered)
  const gitHostId = hostId ?? (projectPath ? hostOfPath(projectPath) : null)
  return (
    <GitHostContext value={gitHostId}>
      <ProjectPathContext value={projectPath}>
        <ChipView chip={chip} state={state} />
      </ProjectPathContext>
    </GitHostContext>
  )
}
