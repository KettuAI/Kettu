import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { Popover } from '@base-ui/react/popover'
import { useTranslation } from 'react-i18next'
import type { ModelMentionRef } from '@shared/model-mentions'
import { isSkillCommand, isStackableCommand, type SlashCommand } from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import { foldersOf } from '@renderer/features/session/composer/mentions'
import { pickSide } from '@renderer/features/side-window/side-actions'
import { usePane } from '@renderer/features/split/pane-context'
import { sessionKeyForHost } from '@renderer/lib/host'
import { onHost } from '@renderer/lib/host-paths'
import { formatShortcut, isMod, isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import type { DraftAttachment } from '@renderer/stores/attachments'
import { ensureFiles, openFile, useFilesStore } from '@renderer/stores/files'
import { useBotsStore } from '@renderer/stores/bots'
import { useGitStore } from '@renderer/stores/git'
import {
  collectProjectGitHubRepos,
  findProjectForRepoPath,
  resolveActiveRepository,
} from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useOverlayPresence } from '@renderer/stores/overlays'
import {
  HOVER_COLLISION_AVOIDANCE,
  hoverCollisionPadding,
  resolveHoverCollisionBoundary,
  useOverlayBoundary,
} from '@renderer/features/shell/overlay-boundary'
import { revealSurface } from '@renderer/features/shell/open-surfaces'
import {
  hasSessionSidePanel,
  openBot,
  openSession,
  panelBrowserSession,
} from '@renderer/stores/view'
import { openViewer } from '@renderer/stores/viewer'
import { openAttachmentPath } from '../attachments/open-attachment'
import { draftKey } from '../media/viewer-items'
import {
  FILE_HOVER_CLOSE_DELAY_MS,
  FILE_HOVER_POPUP_SIZE,
} from '@renderer/features/files/file-hover-model'
import { ChipPreview } from './chip-preview'
import { removeAttachment } from './attachments'
import { ChipView } from './chip-view'
import { isSurfaceMention, mentionResolver, type BotMentionRef, type Chip } from './chips'
import { FileQuoteEditor } from './file-quote-editor'
import { draftQuotes, quoteToken, switchSideQuote, useDraftQuotes } from './draft-quotes'
import { useMentionSurfaces } from './mention-surfaces'
import { draftHostMentions, useDraftHostMentions } from './host-mentions'
import { draftModelMentions, useDraftModelMentions } from './model-mentions'
import { useDraftMentions } from './plugin-mentions'
import { sessionMentionHost } from './session-mentions'
import { draftSessionMentions, useDraftSessionMentions } from './session-mentions'
import type { ComposerEditorHandle } from './editor'
import type { ChipHooks } from './editor-chips'
import { useLinkOpener } from './link-opener'
import { commandSourceName } from './command-source'
import { commandNames, leadingCommands } from './slash'
import { useBoxText, type BoxText } from './use-prompt-box'

// The hover preview opens once the pointer rests on a chip, and stays while it moves between two.
const PREVIEW_DELAY = 350
// "Pasted as a link" stays this long, or until the text changes again.
const PASTED_FOR = 6000

const NO_KEYS: ReadonlySet<string> = new Set()

const POPUP =
  'origin-(--transform-origin) rounded-xl bg-popover text-popover-foreground shadow-menu outline-none [animation-duration:calc(100ms*var(--motion-scale))] data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 motion-reduce:animate-none'

interface ProjectMentionSets {
  files: ReadonlySet<string>
  folders: ReadonlySet<string>
}

const NO_FOLDERS: readonly string[] = []

/** A project's files and folders as sets, made once per listing. */
const projectSets = new WeakMap<
  readonly string[],
  WeakMap<readonly string[], { known: ReadonlySet<string>; sets: ProjectMentionSets }>
>()
export function projectOf(
  paths: readonly string[],
  known: ReadonlySet<string>,
  folders: readonly string[] = NO_FOLDERS,
): ProjectMentionSets {
  let byFolders = projectSets.get(paths)
  const hit = byFolders?.get(folders)
  if (hit && hit.known === known) return hit.sets
  const sets: ProjectMentionSets = { files: known, folders: new Set(foldersOf(paths, folders)) }
  if (!byFolders) {
    byFolders = new WeakMap()
    projectSets.set(paths, byFolders)
  }
  byFolders.set(folders, { known, sets })
  return sets
}

const EMPTY_BOT_REFS: BotMentionRef[] = []

function parseGitHubRepoSlug(raw: string): { owner: string; repo: string } | null {
  const slash = raw.indexOf('/')
  return slash > 0 ? { owner: raw.slice(0, slash), repo: raw.slice(slash + 1) } : null
}

/**
 * The chips of a prompt box: what they resolve against, the attachments they stand for (which the
 * tray leaves out), the preview a chip shows under the pointer, the note after a link is pasted,
 * and the command strip over the box.
 */
export function usePromptChips({
  draft,
  sessionId,
  sidePanel,
  hostId,
  source,
  attachments,
  commands,
  agentName,
  projectPath,
  editor,
  anchor,
  focused,
  popoverOpen,
  onOpenModelChip,
}: {
  draft: string
  sessionId: string | null
  sidePanel?: string | null
  hostId: string | null
  source: BoxText
  attachments: readonly DraftAttachment[]
  commands: readonly SlashCommand[]
  agentName: string
  projectPath: string | null
  editor: RefObject<ComposerEditorHandle | null>
  /** The box, which the command strip sits over. */
  anchor: RefObject<HTMLDivElement | null>
  focused: boolean
  /** A list opens over the box, which the strip leaves room for. */
  popoverOpen: boolean
  /** Called when the user clicks an inline model assignment chip (with optional `part`: 'model' | 'mode'). */
  onOpenModelChip?: (model: ModelMentionRef, element: HTMLElement, part?: string) => void
}) {
  const { t } = useTranslation('composer')
  const paneId = usePane()?.paneId ?? null
  const files = useFilesStore((s) => (projectPath ? s.byProject[projectPath] : undefined))
  const projects = useProjectsStore((s) => s.projects)
  const ownerProject = useMemo(
    () => (projectPath ? findProjectForRepoPath(projects, projectPath) : undefined),
    [projectPath, projects],
  )
  const ownerPath = ownerProject?.path ?? null
  // Select only the serialized GitHub repo slugs so unrelated git status updates never re-render or reconfigure CodeMirror.
  const githubReposKey = useGitStore((s) => {
    if (!projectPath) return ''
    const summaries = ownerPath ? s.repositories[ownerPath] : undefined
    const selectedRepo = ownerPath ? s.selectedRepo[ownerPath] : undefined
    const activeRepoRoot = resolveActiveRepository({
      project: ownerProject,
      summaries,
      sessionFolder: projectPath,
      selectedRepo,
    })
    const { repos, currentRepo } = collectProjectGitHubRepos({
      project: ownerProject,
      sessionFolder: projectPath,
      activeRepoRoot,
      statusMap: s.status,
      summaries,
    })
    const cur = currentRepo ? `${currentRepo.owner}/${currentRepo.repo}` : ''
    return `${cur}\0${repos.map((r) => `${r.owner}/${r.repo}`).join(',')}`
  })
  const { githubRepo, githubRepos } = useMemo(() => {
    if (!githubReposKey) return { githubRepo: null, githubRepos: undefined }
    const sep = githubReposKey.indexOf('\0')
    const curStr = githubReposKey.slice(0, sep)
    const listStr = githubReposKey.slice(sep + 1)
    const repos = listStr
      ? listStr
          .split(',')
          .map(parseGitHubRepoSlug)
          .filter((item): item is { owner: string; repo: string } => item !== null)
      : []
    return {
      githubRepo: curStr ? parseGitHubRepoSlug(curStr) : null,
      githubRepos: repos.length > 0 ? repos : undefined,
    }
  }, [githubReposKey])
  const mentions = useBoxText({ source }, (text) => /[@＠]/.test(text))
  useEffect(() => {
    if (projectPath && mentions) ensureFiles(projectPath)
  }, [projectPath, mentions])
  const project = files ? projectOf(files.paths, files.known, files.folders) : null
  const panel = sidePanel !== undefined ? sidePanel : sessionId
  const surfaces = useMentionSurfaces(panel)
  const plugins = useDraftMentions(draft)
  const quotes = useDraftQuotes(draft)
  const sessionMentions = useDraftSessionMentions(draft)
  const modelMentions = useDraftModelMentions(draft)
  const hostMentions = useDraftHostMentions(draft)
  // Narrow bot subscription to mention metadata so bot status/activity updates keep `chipContext` stable.
  const botsMetaKey = useBotsStore((s) => {
    let key = ''
    for (const bot of Object.values(s.byId)) {
      key += `${bot.id}\0${bot.handle}\0${bot.name}\0${JSON.stringify(bot.avatar)}\0${bot.description ?? ''}\n`
    }
    return key
  })
  const bots = useMemo<BotMentionRef[]>(() => {
    if (!botsMetaKey) return EMPTY_BOT_REFS
    return Object.values(useBotsStore.getState().byId).map((bot) => ({
      id: bot.id,
      handle: bot.handle,
      name: bot.name,
      avatar: bot.avatar,
      description: bot.description,
    }))
  }, [botsMetaKey])
  const resolve = useMemo(
    () => mentionResolver(attachments, project, surfaces, plugins, bots),
    [attachments, project, surfaces, plugins, bots],
  )
  const resolveQuote = useMemo(
    () => (id: string) =>
      quotes.find((item) => item.id === id) ??
      draftQuotes(draft).find((item) => item.id === id) ??
      null,
    [draft, quotes],
  )
  const resolveSession = useMemo(
    () => (id: string) =>
      sessionMentions.find((item) => item.id === id) ??
      draftSessionMentions(draft).find((item) => item.id === id) ??
      null,
    [draft, sessionMentions],
  )
  const resolveModel = useMemo(
    () => (id: string) =>
      modelMentions.find((item) => item.id === id) ??
      draftModelMentions(draft).find((item) => item.id === id) ??
      null,
    [draft, modelMentions],
  )
  const resolveHost = useMemo(
    () => (id: string) =>
      hostMentions.find((item) => item.id === id) ??
      draftHostMentions(draft).find((item) => item.id === id) ??
      null,
    [draft, hostMentions],
  )
  const exclusiveNames = useMemo(
    () => commands.filter((c) => !isSkillCommand(c)).flatMap(commandNames),
    [commands],
  )
  const stackableNames = useMemo(
    () => commands.filter(isStackableCommand).map((c) => c.name),
    [commands],
  )
  const skillNames = useMemo(() => commands.filter(isSkillCommand).map((c) => c.name), [commands])

  // The preview belongs to the text it was opened on: an edit can take its chip away.
  const [editingQuote, setEditingQuote] = useState<{
    draft: string
    quote: (typeof quotes)[number]
  } | null>(null)
  const editing =
    editingQuote?.draft === draft && quotes.includes(editingQuote.quote) ? editingQuote.quote : null
  if (editingQuote && !editing) setEditingQuote(null)
  const [hover, setHover] = useState<{ chip: Chip; element: HTMLElement } | null>(null)
  const hoverTimer = useRef<number | undefined>(undefined)
  const closeTimer = useRef<number | undefined>(undefined)
  const onHover = (chip: Chip | null, element: HTMLElement | null) => {
    window.clearTimeout(hoverTimer.current)
    window.clearTimeout(closeTimer.current)
    if (
      !chip ||
      !element ||
      chip.kind === 'command' ||
      chip.kind === 'plugin' ||
      isSurfaceMention(chip.kind)
    ) {
      closeTimer.current = window.setTimeout(() => setHover(null), FILE_HOVER_CLOSE_DELAY_MS)
      return
    }
    const at = source.text
    hoverTimer.current = window.setTimeout(
      () => {
        if (source.text === at) setHover({ chip, element })
      },
      hover ? 0 : PREVIEW_DELAY,
    )
  }
  useEffect(
    () => () => {
      window.clearTimeout(hoverTimer.current)
      window.clearTimeout(closeTimer.current)
    },
    [],
  )

  const [pasted, setPasted] = useState<{ from: number; to: number } | null>(null)
  // An edit closes the preview and ends "Pasted as a link".
  useEffect(() => {
    let last = source.text
    return source.subscribe(() => {
      if (source.text === last) return
      last = source.text
      if (editing && !last.includes(quoteToken(editing.id))) setEditingQuote(null)
      setHover(null)
      setPasted(null)
    })
  }, [source, editing])
  useEffect(() => {
    if (!pasted) return
    const timer = window.setTimeout(() => setPasted(null), PASTED_FOR)
    return () => window.clearTimeout(timer)
  }, [pasted])
  const keepPasted = () => {
    if (!pasted) return
    editor.current?.keepAsText(pasted.from, pasted.to)
    setPasted(null)
    editor.current?.focus()
  }

  const links = useLinkOpener(panelBrowserSession(panel))
  const open = (chip: Chip, meta?: { element: HTMLElement; part?: string }) => {
    setHover(null)
    if (chip.kind === 'command' || chip.kind === 'skill' || chip.kind === 'host') return
    if (chip.kind === 'model') {
      if (meta?.element) onOpenModelChip?.(chip.model, meta.element, meta.part)
      return
    }
    if (chip.kind === 'quote') {
      const { side, file } = chip.quote
      if (file) {
        openFile(file.projectPath, file.path, file.startLine, {
          ...(file.root && { root: file.root }),
          preview: true,
          excerpt: { column: file.column, text: chip.quote.text },
        })
        return
      }
      // A side chat's quote opens it again, and a quote in one shows where the main chat says it.
      const of = chip.quote.sessionId ?? sessionId
      if (side) {
        if (sessionId) pickSide(sessionId, side.sessionId)
      } else if (of && chip.quote.entryId) {
        emitAppEvent({
          kind: 'reveal-passage',
          sessionId: of,
          paneId: of === sessionId ? paneId : null,
          entryId: chip.quote.entryId,
          start: chip.quote.start ?? 0,
          end: chip.quote.end ?? 0,
          passage: chip.quote.text,
        })
      }
      return
    }
    if (chip.kind === 'session') {
      const targetHost = sessionMentionHost(chip.session)
      const targetId =
        sessionKeyForHost(chip.session.sessionId, targetHost) ?? chip.session.sessionId
      const summary = useSessionsStore.getState().byId[targetId]
      const targetPath = summary?.projectPath ?? onHost(targetHost, chip.session.projectPath)
      openSession(targetId, targetPath)
      return
    }
    if (chip.kind === 'bot') {
      if (chip.bot) openBot(chip.bot.id)
      return
    }
    if (chip.kind === 'link') {
      links.open(chip.url)
      return
    }
    if (isSurfaceMention(chip.kind)) {
      if (chip.kind === 'device' && !hasSessionSidePanel(panel)) return
      if (chip.surfaceId && panel) revealSurface(panel, chip.kind, chip.surfaceId)
      return
    }
    const item = attachments.find((a) => a.key === chip.attachmentKey)
    const attachment = item?.attachment
    if (attachment && item.status === 'ready') {
      if (attachment.type === 'image') {
        openViewer({
          sessionId,
          projectPath,
          draft,
          item: {
            key: draftKey(draft, item.key),
            source: { kind: 'attachment', attachment },
            name: item.name,
            alt: '',
          },
          from: null,
        })
      } else {
        void openAttachmentPath(attachment, projectPath)
      }
      return
    }
    if (chip.path && chip.kind === 'file' && projectPath) {
      openFile(projectPath, chip.path, chip.lines ? Number(chip.lines.split('–')[0]) : null, {
        preview: true,
      })
    }
  }

  // The editor redraws its chips when the context changes, so it changes only with what they
  // show; the handlers are read when they fire.
  const onLinkPasted = (from: number, to: number) => setPasted({ from, to })
  // An attachment a chip stands for needs no tile. One whose chip the user deletes goes with it;
  // one whose text changed some other way shows its tile again.
  const [hidden, setHidden] = useState(NO_KEYS)
  const onMentioned = (keys: ReadonlySet<string>) =>
    setHidden((shown) =>
      shown.size === keys.size && [...keys].every((key) => shown.has(key)) ? shown : keys,
    )
  const onMentionDeleted = (keys: readonly string[]) => {
    for (const key of keys) removeAttachment(draft, key)
  }
  const handlers = useRef({ onHover, open, onLinkPasted, onMentioned, onMentionDeleted })
  useLayoutEffect(() => {
    handlers.current = { onHover, open, onLinkPasted, onMentioned, onMentionDeleted }
  })
  const chipContext = useMemo<ChipHooks>(
    () => ({
      commands: exclusiveNames,
      stackable: stackableNames,
      skills: skillNames,
      resolve,
      resolveQuote,
      resolveSession,
      resolveModel,
      resolveHost,
      githubRepo,
      githubRepos,
      onHover: (chip, element) => handlers.current.onHover(chip, element),
      onOpen: (chip, meta) => handlers.current.open(chip, meta),
      onLinkPasted: (from, to) => handlers.current.onLinkPasted(from, to),
      onMentioned: (keys) => handlers.current.onMentioned(keys),
      onMentionDeleted: (keys) => handlers.current.onMentionDeleted(keys),
      highlight: pasted,
      projectPath,
      hostId,
    }),
    [
      exclusiveNames,
      stackableNames,
      skillNames,
      resolve,
      resolveQuote,
      resolveSession,
      resolveModel,
      resolveHost,
      githubRepo,
      githubRepos,
      pasted,
      projectPath,
      hostId,
    ],
  )

  const keyDown = (event: KeyboardEvent): boolean => {
    if (!pasted || !isMod(event) || !event.shiftKey || event.key.toLowerCase() !== 'v') return false
    event.preventDefault()
    keepPasted()
    return true
  }

  // Track the leading commands, one row each, for the passive command strip. Stackable skills render
  // directly as inline chips with hover previews (like file mentions), so selecting a skill does
  // not keep a persistent floating box open above the composer.
  const leadingKey = useBoxText({ source }, (text) => {
    const names = leadingCommands(text, exclusiveNames, stackableNames).map((token) => token.name)
    return [...new Set(names)].join('\0')
  })
  const activeCommands = useMemo(
    () =>
      leadingKey
        ? leadingKey.split('\0').flatMap((typedName) => {
            const command = commands.find(
              (c) => !isSkillCommand(c) && commandNames(c).includes(typedName),
            )
            return command ? [{ typedName, command }] : []
          })
        : [],
    [leadingKey, commands],
  )
  const strip = activeCommands.length > 0 && focused && !popoverOpen && !hover && !pasted

  // Passive previews and status strips can overlap the native browser view, but do not dismiss on
  // outside clicks and must not suspend window drag regions.
  useOverlayPresence(!!hover)
  useOverlayPresence(!!pasted)
  useOverlayPresence(strip)

  // 右侧面板打开时将悬停预览和粘贴气泡约束在左侧会话列内，避免越界覆盖浏览器原生视图触发冻结。
  const contextBoundary = useOverlayBoundary()
  const hoverBoundary = resolveHoverCollisionBoundary(null, contextBoundary, hover?.element)
  const pastedBoundary = resolveHoverCollisionBoundary(
    null,
    contextBoundary,
    pasted ? anchor.current : null,
  )
  const collisionPadding = hoverCollisionPadding()

  const scrollableFileHover =
    !!hover &&
    (hover.chip.kind === 'file' || hover.chip.kind === 'folder' || hover.chip.kind === 'image')
  const interactiveQuoteHover = !!hover && hover.chip.kind === 'quote'
  const interactiveHover = scrollableFileHover || interactiveQuoteHover

  const overlays: ReactNode = (
    <>
      {links.dialog}
      {editing?.file && (
        <FileQuoteEditor
          key={`${draft}:${editing.id}`}
          draft={draft}
          quote={editing}
          file={editing.file}
          onClose={() => {
            setEditingQuote(null)
            requestAnimationFrame(() => editor.current?.focus())
          }}
        />
      )}
      <Popover.Root open={!!hover}>
        <Popover.Portal>
          <HostPopoverTopLayer>
            <Popover.Positioner
              anchor={hover?.element}
              side="top"
              align="start"
              sideOffset={8}
              collisionBoundary={hoverBoundary}
              collisionPadding={collisionPadding}
              collisionAvoidance={HOVER_COLLISION_AVOIDANCE}
              className={cn(
                'isolate z-(--layer-menu) outline-none',
                !interactiveHover && 'pointer-events-none',
              )}
            >
              <Popover.Popup
                data-overlay-layer=""
                initialFocus={false}
                finalFocus={false}
                onPointerEnter={
                  interactiveHover ? () => window.clearTimeout(closeTimer.current) : undefined
                }
                onPointerLeave={
                  interactiveHover
                    ? () => {
                        window.clearTimeout(closeTimer.current)
                        closeTimer.current = window.setTimeout(
                          () => setHover(null),
                          FILE_HOVER_CLOSE_DELAY_MS,
                        )
                      }
                    : undefined
                }
                className={cn(
                  POPUP,
                  scrollableFileHover
                    ? cn('flex flex-col overflow-hidden p-0', FILE_HOVER_POPUP_SIZE)
                    : interactiveQuoteHover
                      ? 'max-w-[min(var(--available-width,100vw),calc(100vw-24px))] overflow-hidden'
                      : 'pointer-events-none max-w-[min(var(--available-width,100vw),calc(100vw-24px))] overflow-hidden',
                )}
              >
                {hover && (
                  <ChipPreview
                    chip={hover.chip}
                    item={attachments.find(
                      (a) => 'attachmentKey' in hover.chip && a.key === hover.chip.attachmentKey,
                    )}
                    commands={commands}
                    agentName={agentName}
                    sessionId={sessionId}
                    projectPath={projectPath}
                    hostId={hostId}
                    inSession={!!panelBrowserSession(panel) && !isWeb}
                    onOpen={() => open(hover.chip)}
                    onEditQuote={(id) => {
                      const quote = resolveQuote(id)
                      if (!quote?.file) return
                      setHover(null)
                      setEditingQuote({ draft, quote })
                    }}
                    onSwitch={(id) => {
                      setHover(null)
                      switchSideQuote(draft, id)
                    }}
                  />
                )}
              </Popover.Popup>
            </Popover.Positioner>
          </HostPopoverTopLayer>
        </Popover.Portal>
      </Popover.Root>
      <Popover.Root open={!!pasted}>
        <Popover.Portal>
          <HostPopoverTopLayer>
            <Popover.Positioner
              anchor={() =>
                pasted ? (editor.current?.chipElement(pasted.from) ?? anchor.current) : null
              }
              side="top"
              align="start"
              sideOffset={4}
              collisionBoundary={pastedBoundary}
              collisionPadding={collisionPadding}
              collisionAvoidance={HOVER_COLLISION_AVOIDANCE}
              className="isolate z-(--layer-menu) outline-none app-region-no-drag"
            >
              <Popover.Popup
                data-overlay-layer=""
                initialFocus={false}
                finalFocus={false}
                className="flex items-center gap-2.5 rounded-lg bg-toast py-1.5 pr-1.5 pl-2.5 text-hint text-toast-foreground shadow-toast outline-none data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 motion-reduce:animate-none"
              >
                {t('chips.pastedLink')}
                <button
                  type="button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={keepPasted}
                  className="flex h-5.5 items-center gap-1.5 rounded-lg bg-toast-foreground/12 px-1.75 text-small font-semibold outline-none focus-ring hover:bg-toast-foreground/20"
                >
                  {t('chips.pasteAsText')}
                  <span className="opacity-80">{formatShortcut('Mod+Shift+V')}</span>
                </button>
              </Popover.Popup>
            </Popover.Positioner>
          </HostPopoverTopLayer>
        </Popover.Portal>
      </Popover.Root>
      <Popover.Root open={strip}>
        <Popover.Portal>
          <HostPopoverTopLayer>
            <Popover.Positioner
              anchor={anchor}
              side="top"
              align="start"
              sideOffset={4}
              className="pointer-events-none isolate z-(--layer-menu) w-(--anchor-width) outline-none"
            >
              <Popover.Popup
                data-overlay-layer=""
                initialFocus={false}
                finalFocus={false}
                className={cn(
                  POPUP,
                  'pointer-events-none flex flex-col gap-1.5 rounded-code px-2.5 py-1.75 text-hint text-secondary',
                )}
              >
                {activeCommands.map(({ typedName, command }) => (
                  <div key={typedName} className="flex items-center gap-2">
                    <ChipView
                      chip={{
                        kind: 'command',
                        from: 0,
                        to: typedName.length + 1,
                        name: typedName,
                      }}
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {typedName === command.name && command.aliases?.length
                        ? t('slash.withAliases', {
                            description: command.description,
                            aliases: command.aliases.map((alias) => `/${alias}`).join(', '),
                          })
                        : command.description}
                    </span>
                    <span className="shrink-0 text-tertiary">
                      {[commandSourceName(command.source, t) ?? agentName, command.inputHint]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </div>
                ))}
              </Popover.Popup>
            </Popover.Positioner>
          </HostPopoverTopLayer>
        </Popover.Portal>
      </Popover.Root>
    </>
  )

  return { chipContext, hidden, keyDown, overlays, strip }
}
