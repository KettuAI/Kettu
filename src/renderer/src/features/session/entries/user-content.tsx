import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  BubbleChatIcon,
  File01Icon,
  Link01Icon,
  SlidersHorizontalIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { readTextThumb } from '@shared/attachments'
import { ATTACHMENT_IMAGE_TILE_LAYOUT } from '@shared/attachment-tile-layout'
import {
  restoreSessionMentionTokens,
  splitSessionMentionsPrompt,
  type SessionMentionRef,
} from '@shared/bot-session-mentions'
import { githubReferenceFromLink, type GitHubRepository, type GitStatus } from '@shared/git'
import {
  formatHostMentionInlineMarker,
  splitHostMentionsPrompt,
  type HostMentionRef,
} from '@shared/host-mentions'
import { platformName } from '@shared/platform'
import { splitCardValuesPrompt, summarizeCarriedCardValues } from '@shared/reply-cards'
import { sessionKey } from '@shared/session-keys'
import {
  formatModelMentionInlineMarker,
  splitModelMentionsPrompt,
  type ModelMentionRef,
} from '@shared/model-mentions'
import type { PluginMentionRef } from '@shared/plugin-refs'
import {
  isSkillCommand,
  isStackableCommand,
  stripLegacyBotContext,
  type Attachment,
  type ContentRef,
  type ThreadEntry,
  type UserContent,
} from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { basename, bytes, fileUrlPath } from '@renderer/lib/format'
import type { FilePreviewSource } from '@renderer/features/files/file-hover-cache'
import { parseLineRangeText, shouldReadAsText } from '@renderer/features/files/file-hover-model'
import { FileHoverPreview } from '@renderer/features/files/file-hover-preview'
import { relativeToRoot } from '@renderer/features/files/file-location'
import { AgentFileLink, FileLink } from '@renderer/features/files/file-link'
import { ProjectPathContext, useAgentFileRef, useFileRef } from '@renderer/features/files/file-refs'
import { ReferenceHoverCard } from '@renderer/features/git/gh-reference'
import { host, sessionHost } from '@renderer/lib/host'
import { hostOfPath, onHost } from '@renderer/lib/host-paths'
import { hostPlatform, isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { ensureFiles, openFile, useFilesStore } from '@renderer/stores/files'
import { useGitStore } from '@renderer/stores/git'
import { useHostsStore } from '@renderer/stores/hosts'
import {
  findProjectForRepoPath,
  isPathWithinRepo,
  isSingleRootRepoProject,
  normalizeRepoPathKey,
  resolveActiveRepository,
} from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useBotsStore } from '@renderer/stores/bots'
import { useBrowserStore } from '@renderer/stores/browser'
import { useDevicesStore } from '@renderer/stores/devices'
import {
  ensureSessionBrowserTabs,
  useSessionBrowserTabsStore,
} from '@renderer/stores/session-browser-tabs'
import { useTerminalsStore } from '@renderer/stores/terminals'
import { revealSurface } from '@renderer/features/shell/open-surfaces'
import { useThreadsStore } from '@renderer/stores/threads'
import { artifactListShown, useArtifactsStore } from '@renderer/stores/artifacts'
import { hasSessionSidePanel, openBot, openSession } from '@renderer/stores/view'
import { openViewer } from '@renderer/stores/viewer'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import { AttachmentTile, type TileView } from '../attachments/attachment-tile'
import { openAttachmentPath } from '../attachments/open-attachment'
import { TextDialog, type TextDialogTarget } from '../attachments/text-dialog'
import { replayThumb } from '../attachments/thumb'
import { Clamp } from '../clamp'
import { splitAttachedArtifactsPrompt } from '../composer/artifact-attachments'
import { SentBrowserAnnotationChips } from '../composer/browser-annotation-chips'
import { splitBrowserAnnotationsPrompt } from '../composer/browser-annotations'
import { ChipView } from '../composer/chip-view'
import {
  isSurfaceMention,
  mentioned,
  mentionResolver,
  NO_SURFACES,
  type BotMentionRef,
  type Chip,
  type MentionItem,
  type MentionSurfaces,
  type MentionTarget,
} from '../composer/chips'
import { useLinkOpener } from '../composer/link-opener'
import { projectOf } from '../composer/prompt-chips'
import { ArtifactLink } from '../markdown/artifact-link'
import { CarriedImage } from '../media/carried-image'
import { MessagePicture } from '../media/message-picture'
import { CarriedMedia } from '../media/carried-media'
import { SessionIdContext } from '../media/grants'
import { attachmentKey } from '../media/viewer-items'
import { SentText } from './sent-text'

const SentMarkdown = lazyPart(() => import('./sent-markdown'))

const EMPTY_PLUGINS: readonly PluginMentionRef[] = []
const NOOP_RESOLVER = (): MentionTarget | null => null

// Normalized path -> GitHub repo index built once per git status snapshot across all messages.
const statusGitHubIndex = new WeakMap<
  Readonly<Record<string, GitStatus>>,
  Map<string, GitHubRepository>
>()

function gitHubByNormalizedPath(
  statusMap: Readonly<Record<string, GitStatus>>,
): Map<string, GitHubRepository> {
  let index = statusGitHubIndex.get(statusMap)
  if (!index) {
    index = new Map()
    for (const [path, status] of Object.entries(statusMap)) {
      const gh = status.remote?.github
      if (gh) index.set(normalizeRepoPathKey(path), gh)
    }
    statusGitHubIndex.set(statusMap, index)
  }
  return index
}

function parseGitHubRepo(raw: string): GitHubRepository | null {
  const slash = raw.indexOf('/')
  return slash > 0 && slash < raw.length - 1
    ? { owner: raw.slice(0, slash), repo: raw.slice(slash + 1) }
    : null
}

/** Taller than this, a message collapses behind a fade and Show more. */
const COLLAPSED_HEIGHT = 300

const IMAGE = 'max-h-40 max-w-60 rounded-lg object-cover shadow-card'
// Inline-flex removes the button's inner line-box strut so wrapped chips share the exact
// height and `align-middle` + `mb-0.5` optical lift of unwrapped `ChipView` pills.
// Subtract the `mx-0.5` margins from `100%` so long chips never clip inside narrow bubbles.
const SENT_CHIP_BOX =
  'mx-0.5 mb-0.5 inline-flex max-w-[calc(100%-0.25rem)] items-center align-middle select-none'
const SENT_CHIP_BUTTON = `${SENT_CHIP_BOX} rounded-[7px] outline-none focus-visible:focus-ring`

/**
 * The text, images and references of a prompt, as the user wrote them. In the thread, its images
 * open the viewer.
 *
 * User-typed messages render verbatim with Kettu chips and explicit fenced code blocks; set
 * `markdown` only for agent-to-agent or Kettu-authored cards that intentionally carry Markdown.
 */
export function UserContentView({
  content,
  sessionId,
  entryId,
  markdown = false,
}: {
  content: UserContent[]
  sessionId?: string
  entryId?: string
  markdown?: boolean
}) {
  const { t } = useTranslation('composer')
  const projectPath = useContext(ProjectPathContext)
  const sessionPath = useSessionsStore((s) =>
    sessionId ? s.byId[sessionId]?.projectPath : undefined,
  )
  const selfHostId = useHostsStore((s) => s.status?.self.hostId ?? null)
  const contentPath = sessionPath ?? projectPath
  const composerHostId =
    contentPath !== null ? hostOfPath(contentPath) : sessionId ? sessionHost(sessionId) : null
  const rawText = textOf(content)
  const parsedCardValues = splitCardValuesPrompt(rawText)
  const afterCardValues = parsedCardValues ? parsedCardValues.text : rawText
  const parsedArtifacts = splitAttachedArtifactsPrompt(afterCardValues)
  const afterArtifacts = parsedArtifacts ? parsedArtifacts.text : afterCardValues
  const parsedBrowser = splitBrowserAnnotationsPrompt(afterArtifacts)
  const afterBrowser = parsedBrowser ? parsedBrowser.text : afterArtifacts
  const perspective = { composerHostId, selfHostId }
  const parsedSessions = splitSessionMentionsPrompt(afterBrowser)
  const afterSessions = parsedSessions ? parsedSessions.text : afterBrowser
  const parsedHosts = splitHostMentionsPrompt(afterSessions, 'h', perspective)
  const afterHosts = parsedHosts ? parsedHosts.text : afterSessions
  const parsedModels = splitModelMentionsPrompt(afterHosts, 'm', perspective)
  const rawBody = parsedModels ? parsedModels.text : afterHosts
  const restoredSessions = parsedSessions
    ? restoreSessionMentionTokens(rawBody, parsedSessions.sessions, perspective)
    : null
  const text = restoredSessions ? restoredSessions.text : rawBody
  const carriedCards = parsedCardValues?.cards ?? []
  const attachedArtifacts = parsedArtifacts?.artifacts ?? []
  const browserAnnotations = parsedBrowser?.annotations ?? []
  const inlineSessionRefs: SessionMentionRef[] = restoredSessions?.refs ?? []
  const unplacedSessions: SessionMentionRef[] = restoredSessions?.unplaced ?? []
  const mentionedHosts: HostMentionRef[] = parsedHosts?.hosts ?? []
  const mentionedModels: ModelMentionRef[] = parsedModels?.models ?? []
  const hasAttachedArtifacts = attachedArtifacts.length > 0
  const hiddenArtifacts = useArtifactsStore((s) => (hasAttachedArtifacts ? s.hidden : undefined))
  useEffect(() => {
    if (!hasAttachedArtifacts) return
    artifactListShown(true)
    return () => artifactListShown(false)
  }, [hasAttachedArtifacts])
  const visibleArtifacts =
    hasAttachedArtifacts && hiddenArtifacts
      ? attachedArtifacts.filter((artifact) => !hiddenArtifacts.has(artifact.id))
      : attachedArtifacts
  // A command of Kettu's is no name the session's agent lists, but its text starts with it.
  const ran = content.some((c) => c.type === 'text' && c.command)
  const command = ran ? (/^\/(\S+)/.exec(text)?.[1] ?? null) : null
  // A terminal, tab or device shows as the chip its mention in the text is.
  const refs = content.flatMap((c) =>
    c.type === 'ref' && c.ref.kind !== 'plugin' && !isSurfaceMention(MENTIONED[c.ref.kind] ?? '')
      ? [c.ref]
      : [],
  )
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {text && (
        <div className="flex min-w-0 flex-col gap-1">
          <Clamp maxHeight={COLLAPSED_HEIGHT} buttonClassName="-mx-1.5 -mb-0.5">
            <ChipText
              text={text}
              command={command}
              sessionId={sessionId}
              entryId={entryId}
              markdown={markdown}
              models={mentionedModels}
              hosts={mentionedHosts}
              sessions={inlineSessionRefs}
            />
          </Clamp>
        </div>
      )}
      {carriedCards.length > 0 && (
        <div
          role="list"
          aria-label={t('cardValues.sentLabel')}
          className="flex flex-wrap items-center gap-1.5"
        >
          {carriedCards.map((item, i) => (
            <CarriedCardValueChip
              key={i}
              title={item.title || t('cardValues.fallbackTitle')}
              values={item.values}
            />
          ))}
        </div>
      )}
      {visibleArtifacts.length > 0 && (
        <SessionIdContext value={sessionId ?? null}>
          <div
            role="list"
            aria-label={t('artifacts.sentLabel')}
            className="flex flex-wrap items-center gap-1.5"
          >
            {visibleArtifacts.map((artifact) => (
              <span
                key={artifact.id}
                role="listitem"
                className="inline-flex max-w-64 items-center overflow-hidden rounded-md bg-background/60 px-2 py-0.5 text-xs text-secondary shadow-card [&_[data-artifact-ref]]:max-w-full [&_[data-artifact-ref]]:truncate"
              >
                <ArtifactLink location={{ artifactId: artifact.id, place: null }}>
                  {artifact.title}
                </ArtifactLink>
              </span>
            ))}
          </div>
        </SessionIdContext>
      )}
      {browserAnnotations.length > 0 && (
        <SentBrowserAnnotationChips annotations={browserAnnotations} />
      )}
      {unplacedSessions.length > 0 && (
        <div
          role="list"
          aria-label={t('chips.sessionLabel')}
          className="flex flex-wrap items-center gap-1.5"
        >
          {unplacedSessions.map((item) => (
            <button
              key={item.sessionId}
              type="button"
              role="listitem"
              title={`${item.title}${item.projectPath ? `\n${item.projectPath}` : ''}${item.hostName ? ` · ${item.hostName}` : ''}`}
              onClick={() => {
                const targetId = sessionKey(item.clientHostId ?? null, item.sessionId)
                const summary = useSessionsStore.getState().byId[targetId]
                const targetPath =
                  summary?.projectPath ?? onHost(item.clientHostId ?? null, item.projectPath)
                openSession(targetId, targetPath)
              }}
              className="inline-flex h-6 max-w-72 cursor-pointer items-center gap-1.5 overflow-hidden rounded-md bg-background/60 px-2 text-xs text-secondary shadow-card outline-none transition-colors duration-(--duration-fast) hover:text-primary focus-ring"
            >
              <HugeiconsIcon
                icon={BubbleChatIcon}
                strokeWidth={1.9}
                aria-hidden
                className="size-3 shrink-0 text-control-on"
              />
              <span className="min-w-0 truncate font-medium text-primary">{item.title}</span>
              {item.projectName && (
                <span className="max-w-24 shrink-0 truncate text-caption text-tertiary">
                  {item.projectName}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
      {refs.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {refs.map((ref, i) =>
            ref.kind === 'image' ? (
              sessionId && entryId ? (
                <CarriedImage
                  key={i}
                  sessionId={sessionId}
                  entryId={entryId}
                  index={i}
                  image={ref}
                  className={IMAGE}
                />
              ) : 'data' in ref ? (
                <img
                  key={i}
                  alt=""
                  src={`data:${ref.mimeType};base64,${ref.data}`}
                  className={IMAGE}
                />
              ) : null
            ) : ref.kind === 'audio' || ref.kind === 'video' ? (
              <CarriedMedia
                key={i}
                sessionId={sessionId ?? null}
                entryId={entryId ?? null}
                index={i}
                carried={ref}
              />
            ) : (
              <RefChip key={i} contentRef={ref} />
            ),
          )}
        </div>
      )}
    </div>
  )
}

function CarriedCardValueChip({ title, values }: { title: string; values: string }) {
  const [expanded, setExpanded] = useState(false)
  const summary = summarizeCarriedCardValues(values)
  const expandable = summary !== values
  const fullTooltip = `${title}: ${values}`
  if (!expandable) {
    return (
      <span
        role="listitem"
        title={fullTooltip}
        className="inline-flex max-w-full items-center gap-1.5 overflow-hidden rounded-md bg-background/60 px-2 py-0.5 text-xs text-secondary shadow-card"
      >
        <HugeiconsIcon
          icon={SlidersHorizontalIcon}
          strokeWidth={1.9}
          aria-hidden
          className="size-3 shrink-0 text-control-on"
        />
        <span className="shrink-0 font-medium text-primary">{title}</span>
        <span className="min-w-0 truncate">{values}</span>
      </span>
    )
  }
  return (
    <button
      type="button"
      role="listitem"
      aria-expanded={expanded}
      title={fullTooltip}
      onClick={() => setExpanded((prev) => !prev)}
      className={cn(
        'inline-flex max-w-full cursor-pointer gap-1.5 overflow-hidden rounded-md bg-background/60 px-2 py-0.5 text-left text-xs text-secondary shadow-card outline-none transition-colors duration-(--duration-fast) hover:text-primary focus-ring',
        expanded ? 'items-start' : 'items-center',
      )}
    >
      <HugeiconsIcon
        icon={SlidersHorizontalIcon}
        strokeWidth={1.9}
        aria-hidden
        className={cn('size-3 shrink-0 text-control-on', expanded && 'mt-0.5')}
      />
      <span className="shrink-0 font-medium text-primary">{title}</span>
      <span className={cn('min-w-0', expanded ? 'whitespace-normal break-words' : 'truncate')}>
        {expanded ? values : summary}
      </span>
    </button>
  )
}

function textOf(content: readonly UserContent[]): string {
  return content
    .filter((c): c is Extract<UserContent, { type: 'text' }> => c.type === 'text')
    .map((c) => stripLegacyBotContext(c.text))
    .filter(Boolean)
    .join('\n\n')
}

/** The attachments a sent prompt carried. */
function attachmentsOf(entry: ThreadEntry | undefined): Attachment[] {
  if (entry?.kind !== 'user') return []
  return entry.content.flatMap((c) =>
    c.type === 'ref' && c.ref.kind === 'attachment' ? [c.ref.attachment] : [],
  )
}

function useSentEntry(sessionId: string | null | undefined, entryId: string | null | undefined) {
  return useThreadsStore((s) =>
    sessionId && entryId ? s.replicas[sessionId]?.state?.byId[entryId] : undefined,
  )
}

// The mention each kind of reference is written as in the text.
const MENTIONED: Partial<Record<ContentRef['kind'], string>> = {
  terminal: 'terminal',
  page: 'page',
  device: 'device',
}

/** The terminals, browser tabs and devices a sent prompt referenced, as mentions name them. */
function surfacesOf(entry: ThreadEntry | undefined): MentionSurfaces {
  if (entry?.kind !== 'user') return NO_SURFACES
  const terminal: MentionItem[] = []
  const page: MentionItem[] = []
  const device: MentionItem[] = []
  for (const c of entry.content) {
    if (c.type !== 'ref') continue
    const { ref } = c
    if (ref.kind === 'terminal') terminal.push({ id: ref.terminalId, name: ref.name })
    if (ref.kind === 'page') page.push({ id: ref.tabId, name: ref.name })
    if (ref.kind === 'device') device.push({ id: ref.deviceId, name: ref.name })
  }
  return { terminal, page, device }
}

/** The items of plugins a sent prompt mentioned, which its words after `@` name. */
function pluginsOf(entry: ThreadEntry | undefined): PluginMentionRef[] {
  if (entry?.kind !== 'user') return []
  return entry.content.flatMap((c) => (c.type === 'ref' && c.ref.kind === 'plugin' ? [c.ref] : []))
}

/**
 * Resolves a sent prompt's mentions against what it carried, then the project's files. A terminal,
 * tab or device that has gone since reads as missing.
 */
function useSentResolver(
  attachments: readonly Attachment[],
  surfaces: MentionSurfaces,
  plugins: readonly PluginMentionRef[],
  text: string,
  sessionId?: string,
) {
  const projectPath = useContext(ProjectPathContext)
  const mentions = /[@＠]/.test(text)
  const files = useFilesStore((s) =>
    mentions && projectPath ? s.byProject[projectPath] : undefined,
  )
  const terminals = useTerminalsStore((s) =>
    mentions && surfaces.terminal.length > 0
      ? surfaces.terminal
          .filter((t) => s.byId[t.id])
          .map((t) => t.id)
          .join('\n')
      : '',
  )
  const localPages = useBrowserStore((s) =>
    mentions && surfaces.page.length > 0
      ? surfaces.page
          .filter((p) =>
            Object.values(s.bySession).some((b) => b.tabs.some((tab) => tab.id === p.id)),
          )
          .map((p) => p.id)
          .join('\n')
      : '',
  )
  const reportedPages = useSessionBrowserTabsStore((s) =>
    mentions && surfaces.page.length > 0
      ? surfaces.page
          .filter((p) =>
            sessionId
              ? (s.bySession[sessionId] ?? []).some((tab) => tab.id === p.id)
              : Object.values(s.bySession).some((tabs) => tabs.some((tab) => tab.id === p.id)),
          )
          .map((p) => p.id)
          .join('\n')
      : '',
  )
  const devices = useDevicesStore((s) =>
    mentions && surfaces.device.length > 0
      ? surfaces.device
          .filter((d) => s.devices.some((device) => device.id === d.id))
          .map((d) => d.id)
          .join('\n')
      : '',
  )
  const botsById = useBotsStore((s) => (mentions ? s.byId : undefined))
  const bots = useMemo<BotMentionRef[]>(
    () =>
      botsById
        ? Object.values(botsById).map((bot) => ({
            id: bot.id,
            handle: bot.handle,
            name: bot.name,
            avatar: bot.avatar,
            description: bot.description,
          }))
        : [],
    [botsById],
  )
  const hasPageRefs = surfaces.page.length > 0
  useEffect(() => {
    if (projectPath && mentions) ensureFiles(projectPath)
  }, [projectPath, mentions])
  useEffect(() => {
    if (sessionId && hasPageRefs) ensureSessionBrowserTabs(sessionId)
  }, [sessionId, hasPageRefs])
  return useMemo(() => {
    if (!mentions) return NOOP_RESOLVER
    const resolve = mentionResolver(
      attachments.map((a) => ({ key: a.id, name: a.name, kind: a.type, thumb: a.thumb })),
      files ? projectOf(files.paths, files.known, files.folders) : null,
      surfaces,
      plugins,
      bots,
    )
    const live = new Set(
      [terminals, localPages, reportedPages, devices].flatMap((ids) => ids.split('\n')),
    )
    return (token: string) => {
      const target = resolve(token)
      return target && isSurfaceMention(target.kind) && !live.has(target.surfaceId ?? '')
        ? { ...target, missing: true }
        : target
    }
  }, [
    mentions,
    attachments,
    surfaces,
    plugins,
    bots,
    files,
    terminals,
    localPages,
    reportedPages,
    devices,
  ])
}

/** Opens a sent attachment as its tile does: an image in the viewer, a file or folder itself. */
function openSent(
  attachment: Attachment,
  from: HTMLElement,
  where: { sessionId: string | null; entryId: string | null; projectPath: string | null },
) {
  if (attachment.type === 'image') {
    openViewer({
      sessionId: where.sessionId,
      projectPath: where.projectPath,
      draft: where.sessionId,
      item: {
        key: attachmentKey(where.entryId ?? '', attachment.id),
        source: { kind: 'attachment', attachment },
        name: attachment.name,
        alt: '',
      },
      from,
    })
    return
  }
  openAttachmentPath(attachment, where.projectPath).catch((error: unknown) =>
    console.warn(`Could not open ${attachment.name}`, error),
  )
}

/**
 * A prompt's text with its command, mentions and links as the composer showed them: chips that
 * open what they name. A local address opens in the session's browser.
 */
function ChipText({
  text,
  command,
  sessionId,
  entryId,
  markdown,
  models,
  hosts = [],
  sessions,
}: {
  text: string
  /** The name of a command of Kettu's the text starts with. */
  command: string | null
  sessionId?: string
  entryId?: string
  markdown: boolean
  models: readonly ModelMentionRef[]
  hosts?: readonly HostMentionRef[]
  sessions: readonly SessionMentionRef[]
}) {
  const levelName = useLevelName()
  const projectPath = useContext(ProjectPathContext)
  const ownerProject = useProjectsStore((s) =>
    projectPath ? findProjectForRepoPath(s.projects, projectPath) : undefined,
  )
  const ownerPath = ownerProject?.path ?? null
  // Select only the serialized GitHub remote key so unrelated git status updates keep context stable.
  const gitHubKey = useGitStore((s) => {
    if (!projectPath) return ''
    let single = s.status[projectPath]?.remote?.github ?? null
    const summaries = ownerPath ? s.repositories[ownerPath] : undefined
    if (!single && ownerProject && !isSingleRootRepoProject(ownerProject) && summaries?.length) {
      let best: GitHubRepository | null = null
      let bestLen = -1
      for (const summary of summaries) {
        if (summary.failed || !summary.github) continue
        if (isPathWithinRepo(projectPath, summary.root)) {
          const len = normalizeRepoPathKey(summary.root).length
          if (len > bestLen) {
            best = summary.github
            bestLen = len
          }
        }
      }
      if (best) {
        single = best
      } else {
        let validCount = 0
        let onlyGitHub: GitHubRepository | null = null
        for (const summary of summaries) {
          if (!summary.failed) {
            validCount++
            if (validCount === 1) onlyGitHub = summary.github ?? null
            else break
          }
        }
        if (validCount === 1) single = onlyGitHub
      }
    }
    if (single && single.owner && single.repo) return `1:${single.owner}/${single.repo}`

    const selectedRepo = ownerPath ? s.selectedRepo[ownerPath] : undefined
    const activeRepoRoot = resolveActiveRepository({
      project: ownerProject,
      summaries,
      sessionFolder: projectPath,
      selectedRepo,
    })
    const ghByKey = gitHubByNormalizedPath(s.status)
    let currentRepo: GitHubRepository | null =
      ghByKey.get(normalizeRepoPathKey(projectPath)) ?? null
    if (!currentRepo && summaries) {
      let bestLen = -1
      for (const summary of summaries) {
        if (summary.failed || !summary.github) continue
        if (isPathWithinRepo(projectPath, summary.root)) {
          const len = normalizeRepoPathKey(summary.root).length
          if (len > bestLen) {
            bestLen = len
            currentRepo = summary.github
          }
        }
      }
    }
    const seen = new Set<string>()
    const list: string[] = []
    const add = (repo: GitHubRepository | null | undefined) => {
      if (!repo) return
      const lower = `${repo.owner.toLowerCase()}/${repo.repo.toLowerCase()}`
      if (seen.has(lower)) return
      seen.add(lower)
      list.push(`${repo.owner}/${repo.repo}`)
    }
    add(currentRepo)
    if (activeRepoRoot) add(ghByKey.get(normalizeRepoPathKey(activeRepoRoot)))
    if (summaries) {
      for (const summary of summaries) {
        if (!summary.failed) add(summary.github)
      }
    }
    if (ownerProject?.repositories) {
      for (const entry of ownerProject.repositories) {
        if (entry.git && !entry.missing) {
          add(ghByKey.get(normalizeRepoPathKey(entry.path)))
        }
      }
    }
    return list.length > 0 ? `m:${list.join('\0')}` : ''
  })
  const { githubRepo, githubRepos } = useMemo(() => {
    if (!gitHubKey) return { githubRepo: null, githubRepos: undefined }
    if (gitHubKey.startsWith('1:')) {
      return { githubRepo: parseGitHubRepo(gitHubKey.slice(2)), githubRepos: undefined }
    }
    const list = gitHubKey
      .slice(2)
      .split('\0')
      .map(parseGitHubRepo)
      .filter((item): item is GitHubRepository => item !== null)
    return { githubRepo: null, githubRepos: list.length > 0 ? list : undefined }
  }, [gitHubKey])
  const entry = useSentEntry(sessionId, entryId)
  const attachments = useMemo(() => attachmentsOf(entry), [entry])
  const surfaces = useMemo(() => surfacesOf(entry), [entry])
  const plugins = useMemo(() => pluginsOf(entry), [entry])
  const resolve = useSentResolver(attachments, surfaces, plugins, text, sessionId)
  const hasSlash = text.includes('/')
  const commands = useThreadsStore((s) =>
    sessionId && hasSlash ? s.replicas[sessionId]?.state?.session.commands : undefined,
  )
  const resolveModel = useMemo(
    () =>
      models.length > 0 ? (id: string) => models.find((item) => item.id === id) ?? null : undefined,
    [models],
  )
  const resolveHost = useMemo(
    () =>
      hosts.length > 0 ? (id: string) => hosts.find((item) => item.id === id) ?? null : undefined,
    [hosts],
  )
  const resolveSession = useMemo(
    () =>
      sessions.length > 0
        ? (id: string) => sessions.find((item) => item.id === id) ?? null
        : undefined,
    [sessions],
  )
  const context = useMemo(
    () => ({
      commands: [
        ...(commands?.filter((c) => !isSkillCommand(c)).map((c) => c.name) ?? []),
        ...(command === null ? [] : [command]),
      ],
      stackable: commands?.filter(isStackableCommand).map((c) => c.name) ?? [],
      skills: commands?.filter(isSkillCommand).map((c) => c.name) ?? [],
      resolve,
      ...(resolveModel ? { resolveModel } : {}),
      ...(resolveHost ? { resolveHost } : {}),
      ...(resolveSession ? { resolveSession } : {}),
      githubRepo,
      githubRepos,
    }),
    [
      commands,
      command,
      resolve,
      resolveModel,
      resolveHost,
      resolveSession,
      githubRepo,
      githubRepos,
    ],
  )
  const links = useLinkOpener(sessionId)
  const opener = (chip: Chip): ((from: HTMLElement) => void) | null => {
    if (
      chip.kind === 'command' ||
      chip.kind === 'quote' ||
      chip.kind === 'model' ||
      chip.kind === 'host'
    ) {
      return null
    }
    if (chip.kind === 'session') {
      return () => {
        const targetId = sessionKey(chip.session.clientHostId ?? null, chip.session.sessionId)
        const summary = useSessionsStore.getState().byId[targetId]
        const targetPath =
          summary?.projectPath ??
          onHost(chip.session.clientHostId ?? null, chip.session.projectPath)
        openSession(targetId, targetPath)
      }
    }
    if (chip.kind === 'skill') {
      return sessionId
        ? () =>
            emitAppEvent({ kind: 'command-into-composer', sessionId, name: chip.name, skill: true })
        : null
    }
    if (chip.kind === 'link') return () => links.open(chip.url)
    if (chip.kind === 'bot') {
      const id = chip.bot?.id
      return id ? () => openBot(id) : null
    }
    if (isSurfaceMention(chip.kind)) {
      const id = chip.surfaceId
      const kind = chip.kind
      if (!id || !sessionId || chip.missing) return null
      if (kind === 'page') {
        const hasLocal =
          !isWeb &&
          !!useBrowserStore.getState().bySession[sessionId]?.tabs.some((tab) => tab.id === id)
        return hasLocal ? () => revealSurface(sessionId, kind, id) : null
      }
      if (kind === 'device' && !hasSessionSidePanel(sessionId)) return null
      return () => revealSurface(sessionId, kind, id)
    }
    const attachment = attachments.find((a) => a.id === chip.attachmentKey)
    if (attachment) {
      return (from) =>
        openSent(attachment, from, {
          sessionId: sessionId ?? null,
          entryId: entryId ?? null,
          projectPath,
        })
    }
    if (chip.kind !== 'file' || !chip.path || !projectPath) return null
    const path = chip.path
    const line = chip.lines ? Number(chip.lines.split('–')[0]) : null
    return () => openFile(projectPath, path, line, { preview: true })
  }

  const renderChip = (chip: Chip, raw: string) => {
    // A filled chip inside the bubble reads as a box in a box, so the command is colored text.
    // Clicked, it goes into the composer to be sent again.
    if (chip.kind === 'command') {
      const label = (
        <>
          <span className="text-control-on/55">/</span>
          {chip.name}
        </>
      )
      const look = 'font-medium text-control-on'
      if (!sessionId) return <span className={look}>{label}</span>
      return (
        <>
          <button
            type="button"
            aria-label={raw}
            onClick={() =>
              emitAppEvent({ kind: 'command-into-composer', sessionId, name: chip.name })
            }
            className={cn(
              look,
              'rounded-sm outline-none select-none hover:underline focus-visible:focus-ring',
            )}
          >
            {label}
          </button>
          <span aria-hidden className="sr-only">
            {raw}
          </span>
        </>
      )
    }
    const open = opener(chip)
    if (chip.kind === 'file' || chip.kind === 'folder' || chip.kind === 'image') {
      const attachment = attachments.find((a) => a.id === chip.attachmentKey)
      return (
        <SentFileChip
          chip={chip}
          raw={raw}
          projectPath={projectPath}
          attachment={attachment}
          open={open}
        />
      )
    }
    // A selection copies what was typed: the chip's look is left out of it, its text is not.
    const githubRef = chip.kind === 'link' ? githubReferenceFromLink(chip.url) : null
    if (githubRef && open) {
      return (
        <>
          <ReferenceHoverCard
            reference={githubRef}
            sessionId={sessionId ?? null}
            side="top"
            sideOffset={6}
            trigger={
              <button
                type="button"
                aria-label={raw}
                onClick={(event) => open(event.currentTarget)}
                className={SENT_CHIP_BUTTON}
              >
                <ChipView chip={chip} surface className="mx-0 mb-0 min-w-0" />
              </button>
            }
          />
          <span aria-hidden className="sr-only">
            {raw}
          </span>
        </>
      )
    }
    if (chip.kind === 'model') {
      const m = chip.model
      const tooltipLines = [
        [m.hostName, m.agentName, m.modelName, m.providerName].filter(Boolean).join(' · '),
        `${m.agentId} / ${m.modelId}`,
        m.effortLabel || m.effort
          ? levelName(m.effort ?? m.effortLabel ?? '', m.effortLabel)
          : null,
        m.modeLabel || m.mode ? `${m.modeLabel ?? m.mode}` : null,
      ].filter(Boolean)
      return (
        <>
          <span title={tooltipLines.join('\n')} className={SENT_CHIP_BOX}>
            <ChipView chip={chip} surface className="mx-0 mb-0 min-w-0" />
          </span>
          <span className="sr-only">{formatModelMentionInlineMarker(m)}</span>
        </>
      )
    }
    if (chip.kind === 'host') {
      const h = chip.host
      const tooltipLines = [
        h.name,
        h.hostName && h.hostName !== h.name ? h.hostName : null,
        platformName(h.platform),
      ].filter(Boolean)
      return (
        <>
          <span title={tooltipLines.join('\n')} className={SENT_CHIP_BOX}>
            <ChipView chip={chip} surface className="mx-0 mb-0 min-w-0" />
          </span>
          <span className="sr-only">{formatHostMentionInlineMarker(h)}</span>
        </>
      )
    }
    if (chip.kind === 'session' && open) {
      const tooltipLines = [
        chip.session.title,
        chip.session.projectPath || null,
        chip.session.hostName || null,
      ].filter(Boolean)
      return (
        <>
          <button
            type="button"
            aria-label={chip.session.title}
            title={tooltipLines.join('\n')}
            onClick={(event) => open(event.currentTarget)}
            className={SENT_CHIP_BUTTON}
          >
            <ChipView chip={chip} surface className="mx-0 mb-0 min-w-0" />
          </button>
          <span aria-hidden className="sr-only">
            {chip.session.title}
          </span>
        </>
      )
    }
    return (
      <>
        {open ? (
          <button
            type="button"
            aria-label={raw}
            title={chip.kind === 'link' ? chip.url : undefined}
            onClick={(event) => open(event.currentTarget)}
            className={SENT_CHIP_BUTTON}
          >
            <ChipView chip={chip} surface className="mx-0 mb-0 min-w-0" />
          </button>
        ) : (
          <span aria-hidden className={SENT_CHIP_BOX}>
            <ChipView chip={chip} surface className="mx-0 mb-0 min-w-0" />
          </span>
        )}
        <span aria-hidden={open ? true : undefined} className="sr-only">
          {raw}
        </span>
      </>
    )
  }
  return (
    <div className="min-w-0" data-selectable="">
      <SessionIdContext value={sessionId ?? null}>
        {markdown ? (
          <PartBoundary
            fallback={<div className="min-w-0 whitespace-pre-wrap wrap-anywhere">{text}</div>}
          >
            <SentMarkdown text={text} context={context} renderChip={renderChip} />
          </PartBoundary>
        ) : (
          <SentText text={text} context={context} renderChip={renderChip} />
        )}
      </SessionIdContext>
      {links.dialog}
    </div>
  )
}

type SentMentionChip = Exclude<
  Chip,
  { kind: 'command' | 'skill' | 'link' | 'quote' | 'session' | 'model' | 'host' }
>

/**
 * A sent user message's file, folder, or image mention chip with desktop hover preview.
 * Clicking retains the existing open behavior while touch devices render the plain chip only.
 */
function SentFileChip({
  chip,
  raw,
  projectPath,
  attachment,
  open,
}: {
  chip: SentMentionChip
  raw: string
  projectPath: string | null
  attachment: Attachment | undefined
  open: ((from: HTMLElement) => void) | null
}) {
  const [hoverOpen, setHoverOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const range = useMemo(() => parseLineRangeText(chip.lines), [chip.lines])
  const attachmentFsPath = attachment?.uri ? fileUrlPath(attachment.uri, hostPlatform()) : null
  const attachmentRelative =
    attachmentFsPath && projectPath ? relativeToRoot(attachmentFsPath, projectPath) : null
  const projectRelative = chip.path ?? attachmentRelative
  const displayPath = projectRelative ?? attachmentFsPath ?? chip.label
  const previewKind = chip.missing
    ? 'missing'
    : chip.kind === 'folder'
      ? 'folder'
      : chip.kind === 'image'
        ? 'image'
        : 'file'
  const source = useMemo<FilePreviewSource | null>(() => {
    if (previewKind === 'folder' || previewKind === 'missing') return null
    if (!projectPath || !projectRelative) return null
    return {
      kind: 'project',
      projectPath,
      path: projectRelative,
      ...(shouldReadAsText(projectRelative, range) && { asText: true }),
    }
  }, [previewKind, projectPath, projectRelative, range])

  const openFromCard = open
    ? () => {
        const from = triggerRef.current
        if (from) open(from)
        else if (projectPath && projectRelative) {
          openFile(projectPath, projectRelative, range?.start ?? null, { preview: true })
        }
      }
    : null

  const trigger = open ? (
    <button
      ref={triggerRef}
      type="button"
      aria-label={raw}
      onClick={(event) => {
        setHoverOpen(false)
        open(event.currentTarget)
      }}
      className={SENT_CHIP_BUTTON}
    />
  ) : (
    <span aria-hidden className={SENT_CHIP_BOX} />
  )

  return (
    <>
      <FileHoverPreview
        source={source}
        path={displayPath}
        range={range}
        kind={previewKind}
        thumb={attachment?.thumb ?? chip.thumb ?? null}
        size={attachment?.size ?? null}
        onOpen={openFromCard}
        open={hoverOpen}
        onOpenChange={setHoverOpen}
        trigger={trigger}
      >
        <ChipView chip={chip} surface className="mx-0 mb-0 min-w-0" />
      </FileHoverPreview>
      <span aria-hidden={open ? true : undefined} className="sr-only">
        {raw}
      </span>
    </>
  )
}

/** A link, an attachment or content Kettu cannot show, as a labelled chip. */
export function RefChip({
  contentRef,
}: {
  contentRef: Exclude<ContentRef, { kind: 'image' | 'audio' | 'video' | 'plugin' }>
}) {
  const link = contentRef.kind === 'link'
  const uri = link ? contentRef.uri : null
  const file = useFileRef(uri, true)
  const own = useAgentFileRef(uri)
  if (file) return <FileLink file={file} />
  if (own) return <AgentFileLink file={own} />
  const label =
    contentRef.kind === 'link'
      ? contentRef.name || basename(contentRef.uri)
      : contentRef.kind === 'attachment'
        ? contentRef.attachment.name
        : contentRef.kind === 'terminal' ||
            contentRef.kind === 'page' ||
            contentRef.kind === 'device'
          ? contentRef.name
          : contentRef.label
  return (
    <span
      className="inline-flex h-6 max-w-60 items-center gap-1.5 rounded-md bg-background/60 px-2 text-xs text-muted-foreground shadow-card"
      title={link ? contentRef.uri : label}
    >
      {link &&
        (contentRef.uri.startsWith('file:') ? (
          <HugeiconsIcon
            icon={File01Icon}
            strokeWidth={1.9}
            aria-hidden
            className="size-3 shrink-0"
          />
        ) : (
          <HugeiconsIcon
            icon={Link01Icon}
            strokeWidth={1.9}
            aria-hidden
            className="size-3 shrink-0"
          />
        ))}
      <span className="truncate">{label}</span>
    </span>
  )
}

/**
 * A sent message's attachments: tiles in a row above its bubble, which open as in the composer;
 * an image in the viewer, with the thread's other pictures.
 */
export function SentAttachments({
  sessionId,
  entryId,
  attachments,
}: {
  /** Null for a first message whose session does not exist yet, which nothing has sent. */
  sessionId: string | null
  entryId: string | null
  attachments: Attachment[]
}) {
  const [viewing, setViewing] = useState<TextDialogTarget | null>(null)
  const projectPath = useContext(ProjectPathContext)
  const viewerKey = (attachment: Attachment) => attachmentKey(entryId ?? '', attachment.id)
  // A file or folder the text names is its chip there; images stay above as thumbnails.
  const entry = useSentEntry(sessionId, entryId)
  const text = entry?.kind === 'user' ? textOf(entry.content) : ''
  const resolve = useSentResolver(attachments, NO_SURFACES, EMPTY_PLUGINS, text)
  const named = useMemo(() => mentioned(text, resolve), [text, resolve])
  const shown = attachments.filter((a) => a.type === 'image' || !named.has(a.id))
  const open = (attachment: Attachment, from: HTMLElement) => {
    if (attachment.type !== 'text') {
      openSent(attachment, from, { sessionId, entryId, projectPath })
      return
    }
    const hash = attachment.blob
    setViewing({
      name: attachment.name,
      read: () =>
        hash && sessionId
          ? host('sessions.blob', { sessionId, hash })
          : host('attachments.read', { id: attachment.id }),
    })
  }
  if (shown.length === 0) return null
  return (
    <div
      role="list"
      className="ks-user__attachments flex max-w-[85%] flex-wrap justify-end gap-1.5"
    >
      {shown.map((attachment) => {
        const tile = (
          <SentAttachment
            sessionId={sessionId}
            attachment={attachment}
            viewerKey={attachment.type === 'image' ? viewerKey(attachment) : undefined}
            onOpen={open}
          />
        )
        const wrapper = ATTACHMENT_IMAGE_TILE_LAYOUT.large.wrapperClass
        return attachment.type === 'image' && sessionId ? (
          <MessagePicture
            key={attachment.id}
            role="listitem"
            picture={{
              source: { kind: 'attachment', attachment },
              sessionId,
              projectPath,
              name: attachment.name,
              thumb: attachment.thumb,
            }}
            className={wrapper}
          >
            {tile}
          </MessagePicture>
        ) : (
          <div key={attachment.id} role="listitem" className={wrapper}>
            {tile}
          </div>
        )
      })}
      <TextDialog target={viewing} onClose={() => setViewing(null)} />
    </div>
  )
}

/**
 * One sent attachment. A replayed image has no thumbnail, so its bytes are read and a thumbnail
 * made the first time its tile shows.
 */
function SentAttachment({
  sessionId,
  attachment,
  viewerKey,
  onOpen,
}: {
  sessionId: string | null
  attachment: Attachment
  viewerKey?: string
  onOpen: (attachment: Attachment, from: HTMLElement) => void
}) {
  const { t } = useTranslation('composer')
  // The made thumbnail belongs to the bytes it was made from, so another attachment or a byte
  // set that arrives later starts over.
  const key = attachment.thumb ?? attachment.blob
  const [made, setMade] = useState<{
    key: string | null
    thumb: string | null
    failed: boolean
  }>({ key: null, thumb: null, failed: false })
  useEffect(() => {
    if (attachment.thumb || attachment.type !== 'image' || !attachment.blob || !sessionId) return
    let cancelled = false
    void replayThumb(sessionId, attachment).then((thumb) => {
      if (!cancelled) setMade({ key, thumb, failed: thumb === null })
    })
    return () => {
      cancelled = true
    }
  }, [sessionId, key, attachment])
  const current = made.key === key
  const thumb = attachment.thumb ?? (current ? made.thumb : null)
  const failed = current && made.failed
  const view = sentView(attachment, t, thumb, failed)
  return (
    <AttachmentTile
      view={view}
      picture="large"
      role="button"
      tabIndex={0}
      aria-label={`${attachment.name}, ${view.tooltip.split('\n').at(-1)}`}
      data-viewer-key={viewerKey}
      onClick={(event) => onOpen(attachment, event.currentTarget)}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onOpen(attachment, event.currentTarget)
      }}
    />
  )
}

type T = ReturnType<typeof useTranslation<'composer'>>['t']

function sentView(
  attachment: Attachment,
  t: T,
  thumb: string | null = attachment.thumb,
  failed = false,
): TileView {
  const size =
    attachment.type === 'folder'
      ? t('attachments.folder')
      : attachment.size !== null
        ? bytes(attachment.size)
        : null
  const preview = attachment.type === 'text' ? readTextThumb(attachment.thumb) : null
  const lines = preview ? t('attachments.lines', { count: preview.count }) : null
  const facts = [attachment.name, lines, size].filter(Boolean).join(' · ')
  const note =
    attachment.sent === 'image'
      ? t('attachments.sentAsImage')
      : attachment.sent === 'embedded'
        ? t('attachments.sentWithContents')
        : attachment.sent === 'inline'
          ? t('attachments.sentInline')
          : attachment.sent === 'linked'
            ? t(
                attachment.type === 'folder'
                  ? 'attachments.sentLinkedFolder'
                  : 'attachments.sentLinked',
              )
            : null
  const pendingThumb = !failed && attachment.type === 'image' && !thumb && attachment.blob !== null
  return {
    name: attachment.name,
    kind: attachment.type,
    thumb,
    status: failed ? 'failed' : pendingThumb ? 'adding' : 'ready',
    detail: failed ? t('attachments.cannotRead') : (lines ?? size),
    tooltip: note ? `${facts}\n${note}` : facts,
    warn: attachment.type === 'image' && attachment.sent === 'linked' && !attachment.animated,
  }
}
