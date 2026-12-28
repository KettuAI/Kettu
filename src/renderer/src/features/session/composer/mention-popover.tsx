import { Fragment } from 'react'
import {
  ArrowLeft01Icon,
  ArrowMoveDownRightIcon,
  ArrowRight01Icon,
  BubbleChatIcon,
  Folder01Icon,
  GlobalIcon,
  Search01Icon,
  SparklesIcon,
  StackStarIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { resolveAgentSourceStatus } from '@shared/agent-availability'
import type { DelegateTargetAgent } from '@shared/agent-host'
import { artifactModifiedAt, type ArtifactSummary } from '@shared/artifacts'
import { isFullAccessMode, isUnrestrictedSandboxMode } from '@shared/agents'
import type { GrantedBotSessionRow, SessionBrowseScope } from '@shared/bot-session-mentions'
import {
  buildMentionBreadcrumbs,
  relativeMentionDir,
  type MentionBrowseFolder,
} from '@shared/mention-menu'
import type { MatchedModelMentionCandidate } from '@shared/model-mentions'
import { AgentDotWrap, AgentMark } from '@renderer/components/agents/agent-mark'
import { useAgentDot } from '@renderer/components/agents/use-agent-dot'
import { KIND_ICON } from '@renderer/features/artifacts/kinds'
import { artifactKind } from '@renderer/features/artifacts/model'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { Glyph } from '@renderer/features/shell/glyph'
import { useTranslation } from 'react-i18next'
import { pluginText } from '@shared/plugins'
import { Spinner } from '@renderer/components/ui/spinner'
import { addressText } from '@renderer/features/browser/address'
import { VIEW_ICONS } from '@renderer/features/plugin-views/icons'
import { PluginMark } from '@renderer/features/plugin-views/plugin-mark'
import { compactAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { hostProviderStateOf, useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { isSelectableDelegateAgent } from './delegation'
import {
  markedRuns,
  mentionFullPath,
  type MentionDirDisambiguation,
  type MentionRow,
} from './mentions'
import type { BrowserTabMentionRow } from './mention-surfaces'
import type { MentionList } from './use-mention-list'
import type { PluginMentionGroup, PluginRow } from './use-plugin-mentions'

/** Quiet inline keycap used in the popover's bottom navigation hint bar. */
function MentionKbd({ children }: { children: string }) {
  return (
    <kbd className="inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-sm border border-subtle bg-surface px-1 font-sans text-[calc(10px*var(--ui-scale))] leading-none font-medium text-secondary">
      {children}
    </kbd>
  )
}

/** A run of a path, with what the query matched in it in the fox tint. */
function Runs({ text, offset, positions }: { text: string; offset: number; positions: number[] }) {
  return markedRuns(text, offset, positions).map((run, i) =>
    run.marked ? (
      <mark key={i} className="rounded-xs bg-match text-primary">
        {run.text}
      </mark>
    ) : (
      run.text
    ),
  )
}

/** Crisp horizontal divider separating delegation targets from workspace resource references. */
export function MentionDivider() {
  return <div role="separator" data-mention-divider="" className="my-1 border-t border-subtle" />
}

/** Header line (and clickable folder breadcrumb in browse mode) for the "Reference files" section. */
export function MentionHeading({
  id,
  list,
  hasDuplicates = false,
  browseMode = false,
  browseFolder = null,
  onBack,
  onNavigateFolder,
}: {
  id: string
  list: MentionList
  hasDuplicates?: boolean
  browseMode?: boolean
  browseFolder?: MentionBrowseFolder | null
  onBack?: () => void
  onNavigateFolder?: (folder: MentionBrowseFolder | null) => void
}) {
  const { t } = useTranslation('composer')
  const hasFolder = list.rows.some((row) => row.folder)
  const label = hasDuplicates
    ? t('mentions.referenceFilesDisambiguated')
    : t('mentions.referenceFiles')

  if (browseMode && browseFolder) {
    const trail = buildMentionBreadcrumbs(browseFolder, 4)
    return (
      <div
        id={id}
        data-mention-breadcrumb=""
        className="-mx-1.25 mb-1 flex h-7.5 shrink-0 items-center justify-between gap-2 border-b border-subtle px-2.5 pb-0.5 text-small text-tertiary"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1">
          {onBack && (
            <button
              type="button"
              tabIndex={-1}
              aria-label={t('mentions.parentFolder')}
              title={t('mentions.parentFolder')}
              onMouseDown={(event) => event.preventDefault()}
              onClick={onBack}
              className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-tertiary transition-colors hover:bg-hover hover:text-primary"
            >
              <Glyph icon={ArrowLeft01Icon} className="size-3.5" />
            </button>
          )}
          <nav
            aria-label={t('mentions.folderBreadcrumb')}
            title={trail.fullPath || undefined}
            className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden font-mono text-hint"
          >
            <button
              type="button"
              tabIndex={-1}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onNavigateFolder?.(null)}
              className="shrink-0 cursor-pointer rounded-sm px-1 py-0.5 font-sans text-small font-medium text-tertiary transition-colors hover:bg-hover hover:text-primary"
            >
              {t('mentions.rootFolder')}
            </button>
            {trail.elided && (
              <>
                <span aria-hidden className="shrink-0 text-tertiary/60 select-none">
                  /
                </span>
                <span aria-hidden className="shrink-0 px-0.5 text-tertiary select-none">
                  …
                </span>
              </>
            )}
            {trail.segments.map((crumb) => (
              <Fragment key={`${crumb.target?.rootPath ?? ''}\0${crumb.target?.path ?? ''}`}>
                <span aria-hidden className="shrink-0 text-tertiary/60 select-none">
                  /
                </span>
                {crumb.current ? (
                  <span
                    aria-current="location"
                    className="min-w-0 truncate rounded-sm px-1 py-0.5 font-medium text-primary"
                  >
                    {crumb.label}
                  </span>
                ) : (
                  <button
                    type="button"
                    tabIndex={-1}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => onNavigateFolder?.(crumb.target)}
                    className="max-w-28 min-w-0 shrink cursor-pointer truncate rounded-sm px-1 py-0.5 text-tertiary transition-colors hover:bg-hover hover:text-primary"
                  >
                    {crumb.label}
                  </button>
                )}
              </Fragment>
            ))}
          </nav>
        </div>
      </div>
    )
  }

  return (
    <div
      id={id}
      className={cn(
        'flex shrink-0 items-center justify-between gap-2 text-small font-medium text-tertiary',
        browseMode ? '-mx-1.25 mb-1 h-7.5 border-b border-subtle px-2.5 pb-0.5' : 'h-6.5 px-2',
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5 truncate">
        {browseMode && onBack && (
          <button
            type="button"
            tabIndex={-1}
            aria-label={t('mentions.browseFilesBack')}
            title={t('mentions.browseFilesBack')}
            onMouseDown={(event) => event.preventDefault()}
            onClick={onBack}
            className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-tertiary transition-colors hover:bg-hover hover:text-primary"
          >
            <Glyph icon={ArrowLeft01Icon} className="size-3.5" />
          </button>
        )}
        <span className={cn('truncate', browseMode && 'text-secondary')}>{label}</span>
        {!browseMode && list.used && list.rows.length > 0 && !hasDuplicates && (
          <span className="shrink-0 text-caption font-normal text-tertiary">
            · {t('mentions.used')}
          </span>
        )}
      </span>
      {!browseMode && (
        <span className="flex shrink-0 items-center gap-2 text-caption font-normal whitespace-nowrap">
          <span>{t('mentions.keysMove')}</span>
          <span>{t('mentions.keysInsert')}</span>
          {hasFolder && <span>{t('mentions.keysFolder')}</span>}
        </span>
      )}
    </div>
  )
}

/** Single entry row in the empty `@` menu that opens Kettu's native AgentModelPicker in assignment mode. */
export function AssignModelEntryItem({
  id,
  highlighted,
  onHighlight,
  onChoose,
}: {
  id: string
  highlighted: boolean
  onHighlight: () => void
  onChoose: () => void
}) {
  const { t } = useTranslation('composer')
  return (
    <div
      role="option"
      id={id}
      aria-selected={highlighted}
      data-highlighted={highlighted ? '' : undefined}
      data-mention-assign-model=""
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={onHighlight}
      onClick={onChoose}
      className="flex min-h-8 cursor-default items-center gap-2.25 rounded-md px-2 text-menu outline-none select-none"
    >
      <Glyph icon={SparklesIcon} className="size-3.75 shrink-0 text-control-on" />
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium text-primary">{t('mentions.assignModelEntry')}</span>
        <span className="pl-2 text-hint text-tertiary">{t('mentions.assignModelEntryHint')}</span>
      </span>
      <Glyph icon={ArrowRight01Icon} className="size-3.5 shrink-0 text-tertiary" />
    </div>
  )
}

/** Deduplicated `agent × model` keyword match row shown when typing after `@`. */
export function ModelCandidateMentionItem({
  id,
  candidate,
  hostId,
  highlighted,
  onHighlight,
  onChoose,
  onOpenPicker,
}: {
  id: string
  candidate: MatchedModelMentionCandidate
  hostId: string | null
  highlighted: boolean
  onHighlight: () => void
  onChoose: (candidate: MatchedModelMentionCandidate) => void
  onOpenPicker: (candidate: MatchedModelMentionCandidate) => void
}) {
  const { t } = useTranslation('composer')
  const dot = useAgentDot(candidate.agentId, hostId)
  return (
    <div
      role="option"
      id={id}
      aria-selected={highlighted}
      data-highlighted={highlighted ? '' : undefined}
      data-mention-model-candidate={`${candidate.agentId}:${candidate.modelId}`}
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={onHighlight}
      onClick={() => onChoose(candidate)}
      className="flex min-h-7.5 cursor-default items-center gap-2 rounded-md px-2 text-menu outline-none select-none"
    >
      <AgentDotWrap color={dot} size={16}>
        <AgentMark agent={candidate.agentId} size={16} hostId={hostId} />
      </AgentDotWrap>
      <span className="flex min-w-0 flex-auto items-baseline gap-1.5">
        <span className="truncate font-medium text-primary">{candidate.modelName}</span>
        {candidate.defaultEffortLabel && (
          <span className="shrink-0 text-hint text-secondary">{candidate.defaultEffortLabel}</span>
        )}
      </span>
      <span className="flex min-w-0 shrink-9999 items-baseline gap-1.5">
        <span className="shrink-0 text-hint text-tertiary">{candidate.agentName}</span>
        {candidate.providerName && (
          <span className="max-w-48 min-w-0 truncate rounded bg-subtle px-1 py-0.5 text-caption leading-none text-tertiary">
            {candidate.providerName}
          </span>
        )}
      </span>
      <button
        type="button"
        tabIndex={-1}
        aria-label={t('mentions.openModelPicker')}
        title={t('mentions.openModelPickerTooltip')}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          event.stopPropagation()
          onOpenPicker(candidate)
        }}
        className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-tertiary transition-colors hover:bg-hover hover:text-primary"
      >
        <Glyph icon={ArrowRight01Icon} className="size-3.25" />
      </button>
    </div>
  )
}

/** Clickable "Reference files" entry row that opens workspace file & folder browsing inside `@`. */
export function BrowseFilesMentionItem({
  id,
  list,
  highlighted,
  onHighlight,
  onChoose,
}: {
  id: string
  list: MentionList
  highlighted: boolean
  onHighlight: () => void
  onChoose: () => void
}) {
  const { t } = useTranslation('composer')
  const count = list.totalFiles ?? list.files?.paths.length
  const subtitle =
    typeof count === 'number' && count > 0
      ? t('mentions.browseFilesCount', { count })
      : t('mentions.browseFilesHint')
  return (
    <div
      role="option"
      id={id}
      aria-selected={highlighted}
      data-highlighted={highlighted ? '' : undefined}
      data-mention-browse-files=""
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={onHighlight}
      onClick={onChoose}
      className="flex min-h-7.5 cursor-default items-center gap-2.25 rounded-md px-2 text-menu outline-none select-none"
    >
      <Glyph icon={Folder01Icon} className="size-3.75 shrink-0 text-icon" />
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium text-primary">{t('mentions.referenceFiles')}</span>
        <span className="pl-2 text-hint text-tertiary">{subtitle}</span>
      </span>
      <Glyph icon={ArrowRight01Icon} className="size-3.5 shrink-0 text-tertiary" />
    </div>
  )
}

/** A delegatable agent row in the upper section of the `@` menu. */
export function DelegateAgentMentionItem({
  id,
  agent,
  hostId,
  selected,
  highlighted,
  onHighlight,
  onChoose,
}: {
  id: string
  agent: DelegateTargetAgent
  hostId: string | null
  selected: boolean
  highlighted: boolean
  onHighlight: () => void
  onChoose: (agent: DelegateTargetAgent) => void
}) {
  const { t } = useTranslation('composer')
  const liveStatus = useAgentsStore((s) => agentsOn(s, hostId).byId[agent.id])
  const hostProviders = useAgentProvidersStore((s) => hostProviderStateOf(s.byHost, hostId))
  const selectable = isSelectableDelegateAgent(agent)
  const subtitle = agent.harnessName !== agent.name ? agent.harnessName : null
  const sourceStatus =
    agent.status === 'needs_sign_in'
      ? liveStatus
        ? resolveAgentSourceStatus(liveStatus, hostProviders)
        : 'needs_sign_in'
      : 'ready'
  const trailing =
    agent.status === 'needs_sign_in' && sourceStatus === 'no_model_source'
      ? { label: t('delegation.statusNoModelSource'), tone: 'text-warning' }
      : agent.status === 'needs_sign_in' && sourceStatus === 'needs_sign_in'
        ? { label: t('delegation.statusSignIn'), tone: 'text-warning' }
        : agent.status === 'installing'
          ? { label: t('delegation.statusInstalling'), tone: 'text-tertiary' }
          : agent.status === 'failed'
            ? { label: t('delegation.statusFailed'), tone: 'text-danger' }
            : agent.inheritedMode
              ? {
                  label: agent.inheritedMode.name,
                  tone:
                    isFullAccessMode(agent.inheritedMode.id, agent.id) ||
                    isUnrestrictedSandboxMode(agent.inheritedMode.id)
                      ? 'text-danger'
                      : 'text-tertiary',
                }
              : null
  return (
    <div
      role="option"
      id={id}
      aria-selected={highlighted && selectable}
      aria-disabled={!selectable || undefined}
      data-highlighted={highlighted && selectable ? '' : undefined}
      data-disabled={!selectable ? '' : undefined}
      data-mention-delegate-agent={agent.id}
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={() => {
        if (selectable) onHighlight()
      }}
      onClick={() => {
        if (selectable) onChoose(agent)
      }}
      className={cn(
        'flex min-h-7.5 cursor-default items-center gap-2 rounded-md px-2 text-menu outline-none select-none',
        !selectable && 'opacity-50',
      )}
    >
      <AgentMark agent={agent.id} size={16} hostId={hostId} />
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5 truncate">
        <span className="truncate font-medium text-primary">{agent.name}</span>
        {agent.isCurrent && (
          <span className="shrink-0 rounded bg-subtle px-1 py-0.5 text-caption leading-none text-tertiary">
            {t('delegation.current')}
          </span>
        )}
        {subtitle && <span className="truncate text-hint text-tertiary">{subtitle}</span>}
      </span>
      {trailing && (
        <span className={cn('shrink-0 text-caption', trailing.tone)}>{trailing.label}</span>
      )}
      {selected && <Glyph icon={Tick02Icon} className="size-3.5 shrink-0 text-primary" />}
    </div>
  )
}

/** Highlights case-insensitive substring matches of `query` in the fox match tint. */
export function HighlightSubstring({ text, query }: { text: string; query?: string }) {
  const needle = query?.trim()
  if (!needle) return text
  const lower = text.toLowerCase()
  const lowerNeedle = needle.toLowerCase()
  const parts: (string | { match: string; key: number })[] = []
  let start = 0
  let index = lower.indexOf(lowerNeedle, start)
  while (index >= 0) {
    if (index > start) parts.push(text.slice(start, index))
    parts.push({ match: text.slice(index, index + needle.length), key: index })
    start = index + needle.length
    index = lower.indexOf(lowerNeedle, start)
  }
  if (parts.length === 0) return text
  if (start < text.length) parts.push(text.slice(start))
  return parts.map((part) =>
    typeof part === 'string' ? (
      part
    ) : (
      <mark key={part.key} className="rounded-xs bg-match text-primary">
        {part.match}
      </mark>
    ),
  )
}

/** Clickable "Reference sessions ›" entry or typing-overflow row that opens the second-level session browser. */
export function BrowseSessionsMentionItem({
  id,
  totalCount,
  moreCount,
  highlighted,
  onHighlight,
  onChoose,
}: {
  id: string
  totalCount: number
  moreCount?: number
  highlighted: boolean
  onHighlight: () => void
  onChoose: () => void
}) {
  const { t } = useTranslation('composer')
  const subtitle =
    moreCount !== undefined
      ? t('mentions.browseSessionsMore', { count: moreCount })
      : t('mentions.browseSessionsCount', { count: totalCount })
  return (
    <div
      role="option"
      id={id}
      aria-selected={highlighted}
      data-highlighted={highlighted ? '' : undefined}
      data-mention-browse-sessions=""
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={onHighlight}
      onClick={onChoose}
      className="flex min-h-7.5 cursor-default items-center gap-2 rounded-md px-2 text-menu outline-none select-none"
    >
      <Glyph icon={BubbleChatIcon} className="size-3.75 shrink-0 text-icon" />
      <span className="flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden whitespace-nowrap">
        <span className="shrink-0 font-medium text-primary">{t('mentions.referenceSessions')}</span>
        <span className="min-w-0 truncate text-hint text-tertiary">{subtitle}</span>
      </span>
      <Glyph icon={ArrowRight01Icon} className="ml-4 size-3.5 shrink-0 text-tertiary" />
    </div>
  )
}

/** Title line of a second-level `@` view: the way back, its name, the typed query and its keys. */
export function BrowseHeader({
  id,
  title,
  query,
  onBack,
  keys,
}: {
  id: string
  title: string
  query: string
  onBack: () => void
  keys: readonly string[]
}) {
  const { t } = useTranslation('composer')
  return (
    <div
      id={id}
      data-mention-browse-header=""
      className="-mx-1.25 mb-1 flex h-7.5 shrink-0 items-center justify-between gap-3 border-b border-subtle px-2.5 pb-0.5 text-small text-tertiary"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <button
          type="button"
          tabIndex={-1}
          aria-label={t('mentions.browseSessionsBack')}
          title={t('mentions.browseSessionsBack')}
          onMouseDown={(event) => event.preventDefault()}
          onClick={onBack}
          className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-tertiary transition-colors hover:bg-hover hover:text-primary"
        >
          <Glyph icon={ArrowLeft01Icon} className="size-3.5" />
        </button>
        <span className="shrink-0 font-medium text-secondary">{title}</span>
        {query.trim() !== '' && (
          <span className="inline-flex max-w-36 items-center gap-1 rounded-md bg-selected px-1.5 py-0.5 text-caption text-primary">
            <Glyph icon={Search01Icon} className="size-3 shrink-0 text-tertiary" />
            <span className="truncate">{query.trim()}</span>
          </span>
        )}
      </div>
      <span className="ml-4 flex shrink-0 items-center gap-2 text-caption font-normal whitespace-nowrap">
        {keys.map((key) => (
          <span key={key}>{key}</span>
        ))}
      </span>
    </div>
  )
}

/** Header of the second-level `@` "Reference artifacts" view. */
export function ArtifactBrowseHeader({
  id,
  query,
  onBack,
}: {
  id: string
  query: string
  onBack: () => void
}) {
  const { t } = useTranslation('composer')
  return (
    <BrowseHeader
      id={id}
      title={t('mentions.referenceArtifacts')}
      query={query}
      onBack={onBack}
      keys={[t('mentions.keysMove'), t('mentions.keysAttach')]}
    />
  )
}

/** The "Reference artifacts" entry, or the row for the matches left out, opening the full list. */
export function BrowseArtifactsMentionItem({
  id,
  subtitle,
  highlighted,
  onHighlight,
  onChoose,
}: {
  id: string
  subtitle: string
  highlighted: boolean
  onHighlight: () => void
  onChoose: () => void
}) {
  const { t } = useTranslation('composer')
  return (
    <div
      role="option"
      id={id}
      aria-selected={highlighted}
      data-highlighted={highlighted ? '' : undefined}
      data-mention-browse-artifacts=""
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={onHighlight}
      onClick={onChoose}
      className="flex min-h-7.5 cursor-default items-center gap-2.25 rounded-md px-2 text-menu outline-none select-none"
    >
      <Glyph icon={StackStarIcon} className="size-3.75 shrink-0 text-icon" />
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium text-primary">{t('mentions.referenceArtifacts')}</span>
        <span className="pl-2 text-hint text-tertiary">{subtitle}</span>
      </span>
      <Glyph icon={ArrowRight01Icon} className="size-3.5 shrink-0 text-tertiary" />
    </div>
  )
}

/** An artifact row in the `@` menu, which attaches the artifact to the message. */
export function ArtifactMentionItem({
  id,
  artifact,
  projectName,
  query,
  highlighted,
  onHighlight,
  onChoose,
}: {
  id: string
  artifact: ArtifactSummary
  /** Named while the list spans projects. */
  projectName: string | null
  query: string
  highlighted: boolean
  onHighlight: () => void
  onChoose: () => void
}) {
  const now = useNow()
  const modifiedAt = artifactModifiedAt(artifact)
  return (
    <div
      role="option"
      id={id}
      aria-selected={highlighted}
      data-highlighted={highlighted ? '' : undefined}
      data-mention-artifact={artifact.id}
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={onHighlight}
      onClick={onChoose}
      title={artifact.title}
      className="flex min-h-7.5 cursor-default items-center gap-2.25 rounded-md px-2 text-menu outline-none select-none"
    >
      <Glyph icon={KIND_ICON[artifactKind(artifact)]} className="size-3.75 shrink-0 text-icon" />
      <span className="flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden whitespace-nowrap">
        <span className="min-w-0 truncate font-medium text-primary">
          <HighlightSubstring text={artifact.title} query={query} />
        </span>
        {projectName && (
          <span className="max-w-32 shrink-0 truncate text-hint text-tertiary">{projectName}</span>
        )}
      </span>
      {modifiedAt !== null && (
        <span className="ml-4 shrink-0 text-caption text-tertiary tabular-nums whitespace-nowrap">
          {compactAgo(modifiedAt, now)}
        </span>
      )}
    </div>
  )
}

/** Header and scope/archived toolbar for the second-level `@` "Reference sessions" view. */
export function SessionBrowseHeader({
  id,
  query,
  inBotChat,
  hasProject,
  scope,
  projectCount,
  allCount,
  showArchived,
  onBack,
  onScopeChange,
  onShowArchivedChange,
}: {
  id: string
  query: string
  inBotChat: boolean
  hasProject: boolean
  scope: SessionBrowseScope
  projectCount: number
  allCount: number
  showArchived: boolean
  onBack: () => void
  onScopeChange: (scope: SessionBrowseScope) => void
  onShowArchivedChange: (next: boolean) => void
}) {
  const { t } = useTranslation('composer')
  return (
    <div className="shrink-0">
      <BrowseHeader
        id={id}
        title={t('mentions.referenceSessions')}
        query={query}
        onBack={onBack}
        keys={[
          t('mentions.keysMove'),
          t('mentions.keysInsert'),
          ...(!inBotChat && hasProject ? [t('mentions.sessionsKeysScope')] : []),
        ]}
      />
      {!inBotChat && (
        <div
          data-mention-sessions-controls=""
          className="flex h-7.5 items-center justify-between gap-4 px-1 pb-1"
        >
          <div
            role="tablist"
            aria-label={t('mentions.referenceSessions')}
            className="inline-flex items-center gap-0.5 rounded-lg bg-selected p-0.5 text-small"
          >
            <button
              type="button"
              role="tab"
              tabIndex={-1}
              aria-selected={scope === 'project'}
              disabled={!hasProject}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => hasProject && onScopeChange('project')}
              className={cn(
                'inline-flex h-5.5 items-center gap-1.25 rounded-md px-2 text-small transition-colors outline-none',
                !hasProject
                  ? 'cursor-not-allowed text-tertiary opacity-45'
                  : scope === 'project'
                    ? 'cursor-default bg-popover font-medium text-primary shadow-xs ring-1 ring-border-default/60'
                    : 'cursor-pointer text-tertiary hover:text-primary',
              )}
            >
              <span>{t('mentions.sessionsScopeProject')}</span>
              {hasProject && (
                <span className="text-caption text-tertiary tabular-nums">{projectCount}</span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              tabIndex={-1}
              aria-selected={scope === 'all'}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onScopeChange('all')}
              className={cn(
                'inline-flex h-5.5 items-center gap-1.25 rounded-md px-2 text-small transition-colors outline-none',
                scope === 'all'
                  ? 'cursor-default bg-popover font-medium text-primary shadow-xs ring-1 ring-border-default/60'
                  : 'cursor-pointer text-tertiary hover:text-primary',
              )}
            >
              <span>{t('mentions.sessionsScopeAll')}</span>
              <span className="text-caption text-tertiary tabular-nums">{allCount}</span>
            </button>
          </div>
          <button
            type="button"
            role="switch"
            tabIndex={-1}
            aria-checked={showArchived}
            data-mention-show-archived=""
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onShowArchivedChange(!showArchived)}
            className={cn(
              'inline-flex shrink-0 cursor-pointer items-center gap-1.5 text-small transition-colors outline-none select-none',
              showArchived ? 'text-primary' : 'text-tertiary hover:text-secondary',
            )}
          >
            <span
              aria-hidden
              className={cn(
                'relative inline-flex h-3.5 w-6 shrink-0 items-center rounded-full transition-colors duration-(--duration-fast)',
                showArchived ? 'bg-control-on' : 'bg-border-strong',
              )}
            >
              <span
                className={cn(
                  'size-2.5 rounded-full bg-popover shadow-xs transition-transform duration-(--duration-fast)',
                  showArchived ? 'translate-x-3' : 'translate-x-0.5',
                )}
              />
            </span>
            <span className="whitespace-nowrap">{t('mentions.sessionsShowArchived')}</span>
          </button>
        </div>
      )}
    </div>
  )
}

/** A session row in the `@` menu (shared across regular chats, New session, and Bot chats). */
export function ProjectSessionMentionItem({
  id,
  row,
  showProject = true,
  query = '',
  highlighted,
  onHighlight,
  onChoose,
}: {
  id: string
  row: GrantedBotSessionRow
  showProject?: boolean
  query?: string
  highlighted: boolean
  onHighlight: () => void
  onChoose: (row: GrantedBotSessionRow) => void
}) {
  const { t } = useTranslation('composer')
  const now = useNow()
  const offline = Boolean(row.offline)
  const computerLabel = row.hostName ?? t('place.unknownHost')
  const parentLabel =
    row.parentTitle === undefined
      ? null
      : t('mentions.subSessionOf', { title: row.parentTitle || t('mentions.untitledSession') })
  const tooltip = offline
    ? t('mentions.sessionsOfflineTooltip', { name: computerLabel })
    : [row.title, parentLabel, row.projectPath || null, row.hostName || null]
        .filter(Boolean)
        .join('\n')

  return (
    <div
      role="option"
      id={id}
      aria-selected={highlighted && !offline}
      aria-disabled={offline || undefined}
      data-highlighted={highlighted && !offline ? '' : undefined}
      data-disabled={offline ? '' : undefined}
      data-mention-project-session={row.sessionId}
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={() => {
        if (!offline) onHighlight()
      }}
      onClick={() => {
        if (!offline) onChoose(row)
      }}
      title={tooltip}
      className={cn(
        'flex min-h-7.5 cursor-default items-center gap-2 rounded-md px-2 text-menu outline-none select-none',
        offline && 'opacity-50',
      )}
    >
      <Glyph
        icon={parentLabel ? ArrowMoveDownRightIcon : BubbleChatIcon}
        className="size-3.75 shrink-0 text-icon"
      />
      <span className="flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden whitespace-nowrap">
        <span className="min-w-0 truncate font-medium text-primary">
          <HighlightSubstring text={row.title} query={query} />
        </span>
        {parentLabel && (
          <span className="max-w-56 min-w-16 truncate text-hint text-tertiary">{parentLabel}</span>
        )}
        {showProject && row.projectName && (
          <span className="max-w-32 shrink-0 truncate text-hint text-tertiary">
            <HighlightSubstring text={row.projectName} query={query} />
          </span>
        )}
      </span>
      <span className="ml-4 flex shrink-0 items-center gap-1.5">
        {row.hostName && (
          <span className="max-w-28 shrink-0 truncate rounded bg-subtle px-1.25 py-0.5 text-caption leading-tight text-tertiary">
            {row.hostName}
          </span>
        )}
        {row.archived && (
          <span className="shrink-0 rounded bg-subtle px-1.25 py-0.5 text-caption leading-tight text-tertiary">
            {t('mentions.sessionsArchived')}
          </span>
        )}
        {offline ? (
          <span className="shrink-0 text-caption text-tertiary whitespace-nowrap">
            {t('mentions.sessionsOffline')}
          </span>
        ) : row.needsApproval ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-caption text-warning whitespace-nowrap">
            <span aria-hidden className="size-1.5 rounded-full bg-warning" />
            <span>{t('mentions.sessionNeedsApproval')}</span>
          </span>
        ) : row.running ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-caption text-success whitespace-nowrap">
            <span aria-hidden className="size-1.5 rounded-full bg-success" />
            <span>{t('mentions.sessionRunning')}</span>
          </span>
        ) : (
          <span className="shrink-0 text-caption text-tertiary tabular-nums whitespace-nowrap">
            {compactAgo(row.updatedAt, now)}
          </span>
        )}
      </span>
    </div>
  )
}

/** A mention's row: type icon, filename first (kept readable), then its parent folder dimmed. */
export function MentionItem({
  id,
  row,
  highlighted,
  disambiguation,
  browseBasePath = null,
  hideRootLabel = false,
  onHighlight,
  onChoose,
  onOpenFolder,
}: {
  id: string
  row: MentionRow
  highlighted: boolean
  disambiguation?: MentionDirDisambiguation
  browseBasePath?: string | null
  hideRootLabel?: boolean
  onHighlight: () => void
  onChoose: (row: MentionRow) => void
  onOpenFolder?: (row: MentionRow) => void
}) {
  const { t } = useTranslation('composer')
  const slash = row.path.lastIndexOf('/')
  const nameStart = slash + 1
  const name = row.path.slice(nameStart)
  const dir = slash >= 0 ? row.path.slice(0, slash) : ''
  const relDir = relativeMentionDir(row.path, browseBasePath)
  const showDir = disambiguation?.diff ? Boolean(dir) : Boolean(relDir)
  const fullPath = mentionFullPath(row)
  const diffPillClass = highlighted
    ? 'bg-control-on-tint text-control-on'
    : 'bg-subtle text-primary'
  const showOpenFolder = row.folder && Boolean(onOpenFolder)
  return (
    <div
      role="option"
      id={id}
      aria-selected={highlighted}
      data-highlighted={highlighted ? '' : undefined}
      // Pressing a row keeps the focus, and with it the caret, in the box.
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={onHighlight}
      onClick={() => onChoose(row)}
      title={fullPath}
      className={cn(
        'flex min-h-7.5 cursor-default items-center gap-2.25 rounded-md pl-2 text-menu outline-none select-none',
        showOpenFolder ? 'pr-1' : 'pr-2',
      )}
    >
      <FileTypeIcon path={row.path} folder={row.folder} className="size-4 shrink-0" />
      <span className="flex min-w-0 flex-1 items-baseline gap-2 font-mono text-hint">
        <span
          className={cn(
            'truncate font-medium text-primary',
            showDir
              ? disambiguation?.diff
                ? 'max-w-[55%] shrink-0'
                : 'max-w-[62%] shrink-0'
              : 'min-w-0',
          )}
        >
          <Runs text={name} offset={nameStart} positions={row.positions} />
          {row.folder && '/'}
        </span>
        {showDir &&
          (disambiguation?.diff ? (
            <span className="flex min-w-0 flex-1 items-baseline gap-0.5 overflow-hidden text-tertiary">
              {(disambiguation.prefixElided || disambiguation.prefix) && (
                <span className="min-w-0 shrink truncate">
                  {disambiguation.prefixElided && '…/'}
                  {disambiguation.prefix && (
                    <Runs
                      text={disambiguation.prefix.text}
                      offset={disambiguation.prefix.offset}
                      positions={row.positions}
                    />
                  )}
                </span>
              )}
              <span
                data-mention-diff=""
                className={cn(
                  'max-w-full min-w-0 shrink-0 truncate rounded-md px-1.25 py-px font-medium',
                  diffPillClass,
                )}
              >
                <Runs
                  text={disambiguation.diff.text}
                  offset={disambiguation.diff.offset}
                  positions={row.positions}
                />
              </span>
              {disambiguation.suffix && (
                <span className="min-w-0 shrink truncate">
                  <Runs
                    text={disambiguation.suffix.text}
                    offset={disambiguation.suffix.offset}
                    positions={row.positions}
                  />
                </span>
              )}
            </span>
          ) : (
            relDir && (
              <span className="min-w-0 flex-1 truncate text-tertiary">
                <Runs text={relDir.text} offset={relDir.offset} positions={row.positions} />
              </span>
            )
          ))}
      </span>
      {row.rootLabel &&
        !hideRootLabel &&
        (disambiguation?.highlightRootLabel ? (
          <span
            data-mention-diff=""
            className={cn(
              'ml-2 shrink-0 rounded-md px-1.25 py-px text-hint font-medium',
              diffPillClass,
            )}
          >
            {row.rootLabel}
          </span>
        ) : (
          <span className="shrink-0 pl-3 text-hint text-tertiary">{row.rootLabel}</span>
        ))}
      {row.folder &&
        (onOpenFolder ? (
          <button
            type="button"
            tabIndex={-1}
            data-mention-open-folder=""
            aria-label={t('mentions.openFolder')}
            title={t('mentions.openFolderTooltip')}
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation()
              onOpenFolder(row)
            }}
            className={cn(
              'ml-1 inline-flex h-5.5 shrink-0 cursor-pointer items-center justify-center gap-0.5 rounded-sm text-caption leading-none font-medium transition-colors',
              highlighted
                ? 'bg-control-on-tint px-1.75 text-control-on hover:bg-control-on/15'
                : 'min-w-6 px-1 text-tertiary hover:bg-control-on-tint hover:text-control-on',
            )}
          >
            {highlighted && <span>{t('mentions.openFolderAction')}</span>}
            <Glyph icon={ArrowRight01Icon} className="size-3.25" />
          </button>
        ) : (
          <span className="shrink-0 pl-2 text-hint text-tertiary">{t('mentions.folder')}</span>
        ))}
    </div>
  )
}

/** A session browser tab row in the `@` mention popover: globe icon, title, and short address. */
export function BrowserTabMentionItem({
  id,
  row,
  highlighted,
  onHighlight,
  onChoose,
}: {
  id: string
  row: BrowserTabMentionRow
  highlighted: boolean
  onHighlight: () => void
  onChoose: (row: BrowserTabMentionRow) => void
}) {
  const address = row.url ? (addressText(row.url) ?? row.url) : null
  const subtitle = address && address !== row.name ? address : null
  return (
    <div
      role="option"
      id={id}
      aria-selected={highlighted}
      data-highlighted={highlighted ? '' : undefined}
      // Pressing a row keeps the focus, and with it the caret, in the box.
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={onHighlight}
      onClick={() => onChoose(row)}
      title={row.url ? `${row.name}\n${row.url}` : row.name}
      className="flex min-h-7.5 cursor-default items-center gap-2.25 rounded-md px-2 text-menu outline-none select-none"
    >
      <Glyph icon={GlobalIcon} className="size-3.75 shrink-0 text-icon" />
      <span className="min-w-0 flex-1 truncate">
        <span className="text-primary">{row.name}</span>
        {subtitle && <span className="pl-2 font-mono text-hint text-tertiary">{subtitle}</span>}
      </span>
    </div>
  )
}

/** A plugin source's heading in the list: the plugin's mark and the source's name. */
export function PluginGroupHeading({ id, group }: { id: string; group: PluginMentionGroup }) {
  const { i18n } = useTranslation('composer')
  const { source, decl } = group
  return (
    <div
      id={id}
      className="flex h-6.5 shrink-0 items-center gap-2 px-2 text-small font-medium text-tertiary"
    >
      <PluginMark source={source} />
      <span className="min-w-0 truncate">
        {pluginText(decl.title, source.title, i18n.language)}
      </span>
      {group.searching && group.items.length > 0 && <Spinner className="size-3 shrink-0" />}
    </div>
  )
}

/** What a plugin source says while it has no items: that it is searching, or why it failed. */
export function PluginGroupNote({ group }: { group: PluginMentionGroup }) {
  const { t } = useTranslation('composer')
  if (group.error) {
    const { code, detail } = group.error
    return (
      <p className="px-2 pb-1.5 text-small text-danger" title={detail}>
        {t(`mentions.pluginError.${code}`)}
        {detail && (
          <span className="mt-0.5 line-clamp-3 font-mono text-hint break-words text-tertiary">
            {detail}
          </span>
        )}
      </p>
    )
  }
  if (!group.searching) return null
  return (
    <p className="flex items-center gap-2 px-2 pb-1.5 text-small text-tertiary">
      <Spinner className="size-3.5" />
      {t('mentions.pluginSearching')}
    </p>
  )
}

/** An item of a plugin's: its icon, its title, what the plugin says under it, and its figure. */
export function PluginItem({
  id,
  row,
  group,
  highlighted,
  onHighlight,
  onChoose,
}: {
  id: string
  row: PluginRow
  group: PluginMentionGroup
  highlighted: boolean
  onHighlight: () => void
  onChoose: (row: PluginRow) => void
}) {
  const { item } = row
  return (
    <div
      role="option"
      id={id}
      aria-selected={highlighted}
      data-highlighted={highlighted ? '' : undefined}
      // Pressing a row keeps the focus, and with it the caret, in the box.
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={onHighlight}
      onClick={() => onChoose(row)}
      title={item.subtitle ? `${item.title}\n${item.subtitle}` : item.title}
      className="flex min-h-7.5 cursor-default items-center gap-2.25 rounded-md px-2 text-menu outline-none select-none"
    >
      <Glyph
        icon={VIEW_ICONS[item.icon ?? group.decl.icon ?? 'tag']}
        className="size-3.75 shrink-0 text-icon"
      />
      <span className="min-w-0 flex-1 truncate">
        <span className="text-primary">{item.title}</span>
        {item.subtitle && (
          <span className="pl-2 font-mono text-hint text-tertiary">{item.subtitle}</span>
        )}
      </span>
      {item.end && <span className="shrink-0 pl-3 text-hint text-tertiary">{item.end}</span>}
    </div>
  )
}

/**
 * The footer under the rows: in folder browse mode, an empty-state note if applicable plus a
 * restrained keyboard hint bar (Enter to select, → to enter folder, ← to go back); otherwise the
 * highlighted row's full workspace-relative path or status text.
 */
export function MentionFooter({
  list,
  more = 0,
  activeRow = null,
  suppressNoProject = false,
  suppressKeysHint = false,
  browseMode = false,
  browseFolder = null,
  query = '',
}: {
  list: MentionList
  more?: number
  activeRow?: MentionRow | null
  suppressNoProject?: boolean
  suppressKeysHint?: boolean
  browseMode?: boolean
  browseFolder?: MentionBrowseFolder | null
  query?: string
}) {
  const { t } = useTranslation('composer')
  const { files } = list

  if (browseMode) {
    if (!files) {
      return (
        <p className="shrink-0 px-3 pt-1 pb-1.5 text-small text-tertiary">
          <span className="flex items-center gap-2">
            <Spinner className="size-3.5" />
            {t('mentions.loading')}
          </span>
        </p>
      )
    }
    if (files.error && files.paths.length === 0 && files.folders.length === 0) {
      return <p className="shrink-0 px-3 pt-1 pb-1.5 text-small text-danger">{files.error}</p>
    }
    const emptyNote =
      list.rows.length === 0
        ? browseFolder
          ? query === ''
            ? t('mentions.emptyFolder')
            : t('mentions.noFolderMatch')
          : query === ''
            ? t('mentions.emptyProject')
            : t('mentions.noFileMatch')
        : null
    const showNestedPath =
      Boolean(activeRow) &&
      query !== '' &&
      relativeMentionDir(activeRow!.path, browseFolder?.path ?? null) !== null
    const hasFolder = list.rows.some((row) => row.folder)
    return (
      <>
        {emptyNote && (
          <p className="shrink-0 px-3 py-3 text-center text-small text-tertiary">{emptyNote}</p>
        )}
        <div className="-mx-1.25 mt-1 -mb-1.25 shrink-0 border-t border-subtle bg-subtle">
          {showNestedPath && activeRow && (
            <div
              data-mention-path-footer=""
              className="flex items-start gap-1.5 border-b border-subtle px-2.5 py-1 font-mono text-code-sm text-secondary"
              title={mentionFullPath(activeRow)}
            >
              <Glyph icon={Folder01Icon} size={12} className="mt-0.5 shrink-0 text-tertiary" />
              <span className="min-w-0 flex-1 break-all">{mentionFullPath(activeRow)}</span>
            </div>
          )}
          <div
            data-mention-kbd-footer=""
            className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-2.5 py-1.5 text-caption text-tertiary"
          >
            {list.rows.length > 0 && (
              <span className="flex items-center gap-1.5 whitespace-nowrap">
                <MentionKbd>↵</MentionKbd>
                <span>
                  {activeRow?.folder
                    ? t('mentions.kbdSelectFolder')
                    : activeRow
                      ? t('mentions.kbdSelectFile')
                      : t('mentions.kbdSelect')}
                </span>
              </span>
            )}
            <span className="ml-auto flex items-center gap-2 whitespace-nowrap">
              {hasFolder && (
                <>
                  <span
                    className={cn(
                      'flex items-center gap-1',
                      activeRow?.folder ? 'text-secondary' : 'text-tertiary',
                    )}
                  >
                    <MentionKbd>→</MentionKbd>
                    <span>{t('mentions.kbdOpenFolder')}</span>
                  </span>
                  <span aria-hidden className="text-tertiary/50">
                    ·
                  </span>
                </>
              )}
              <span className="flex items-center gap-1">
                <MentionKbd>←</MentionKbd>
                <span>
                  {browseFolder ? t('mentions.kbdParentFolder') : t('mentions.kbdBackMenu')}
                </span>
              </span>
            </span>
          </div>
        </div>
      </>
    )
  }

  if (activeRow) {
    const fullPath = mentionFullPath(activeRow)
    return (
      <div
        data-mention-path-footer=""
        className="-mx-1.25 mt-1 -mb-1.25 flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-subtle bg-subtle px-3 py-1.5"
        title={fullPath}
      >
        <span className="flex min-w-0 flex-1 items-start gap-1.5 font-mono text-code-sm text-secondary">
          <Glyph icon={Folder01Icon} size={12} className="mt-0.5 shrink-0 text-tertiary" />
          <span className="min-w-0 flex-1 break-all">{fullPath}</span>
        </span>
        {activeRow.folder && (
          <span
            data-mention-kbd-footer=""
            className="flex shrink-0 items-center gap-2 text-caption text-tertiary whitespace-nowrap"
          >
            <span className="flex items-center gap-1">
              <MentionKbd>↵</MentionKbd>
              <span>{t('mentions.kbdSelectFolder')}</span>
            </span>
            <span aria-hidden className="text-tertiary/50">
              ·
            </span>
            <span className="flex items-center gap-1 text-secondary">
              <MentionKbd>→</MentionKbd>
              <span>{t('mentions.kbdOpenFolder')}</span>
            </span>
          </span>
        )}
      </div>
    )
  }

  let line
  if (list.rows.length > 0) {
    return null
  } else if (more > 0) {
    if (suppressKeysHint) return null
    line = (
      <span className="flex gap-3">
        <span>{t('mentions.keysMove')}</span>
        <span>{t('mentions.keysInsert')}</span>
      </span>
    )
  } else if (list.noProject) {
    if (suppressNoProject) return null
    line = t('mentions.chooseProject')
  } else if (!files) {
    line = (
      <span className="flex items-center gap-2">
        <Spinner className="size-3.5" />
        {t('mentions.loading')}
      </span>
    )
  } else if (files.error && files.paths.length === 0 && files.folders.length === 0) {
    line = <span className="text-danger">{files.error}</span>
  } else if (list.used) {
    line =
      list.folderCount && list.folderCount > 1
        ? t('mentions.toSearchFolders', {
            count: list.totalFiles ?? files.paths.length,
            folders: list.folderCount,
          })
        : t('mentions.toSearch', { count: files.paths.length })
  } else {
    return null
  }
  return (
    <p
      className={cn(
        'shrink-0 px-3 pt-1 pb-1.5 text-small text-tertiary',
        more > 0 && 'mx-1 border-t border-subtle pt-1.5',
      )}
    >
      {line}
    </p>
  )
}
