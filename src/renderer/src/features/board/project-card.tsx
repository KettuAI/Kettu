import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { ArrowDown01Icon, Copy01Icon, GitBranchIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { computeProjectCardRowLayout } from '@shared/board'
import { Button } from '@renderer/components/ui/button'
import { openGitPane } from '@renderer/features/git/pane/open-pane'
import { contextSummary, shownUsage } from '@renderer/features/session/composer/context-bar'
import { useHostInfo } from '@renderer/features/session/composer/host-info'
import { WORKTREE_ICON } from '@renderer/features/session/worktree/worktree-icon'
import { NO_PROJECT_ICON } from '@renderer/features/shell/no-project-icon'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { basename, exactCount, tokens } from '@renderer/lib/format'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { sessionFolder } from '@renderer/lib/session-folder'
import { useBotsStore } from '@renderer/stores/bots'
import { useGitStore } from '@renderer/stores/git'
import { useTerminalAllowed } from '@renderer/stores/hosts'
import {
  findProjectForPath,
  findProjectForSession,
  projectFolders,
  useProjectsStore,
} from '@renderer/stores/projects'
import { isProjectRepository } from '@renderer/stores/project-repos'
import { useThreadsStore } from '@renderer/stores/threads'
import { toggleTerminal } from '@renderer/stores/view'
import { Fold } from './row-parts'

/** Shortens `/Users/<name>/...` or `/home/<name>/...` prefixes to `~/...` for compact display. */
function shortenDisplayPath(raw: string): string {
  return raw.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~')
}

/** Computes a pill's natural width from its unclipped text width so wrap checks never latch on container width. */
function measurePillWidth(pill: HTMLElement, textEl: HTMLElement): number {
  const style = getComputedStyle(pill)
  const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)
  const gapX = parseFloat(style.columnGap) || 0
  const textWidth = Math.max(textEl.getBoundingClientRect().width, textEl.scrollWidth)
  let extrasWidth = 0
  let childCount = 0
  for (const child of pill.children) {
    childCount += 1
    if (child !== textEl) {
      extrasWidth += child.getBoundingClientRect().width
    }
  }
  return Math.ceil(padX + extrasWidth + textWidth + Math.max(0, childCount - 1) * gapX)
}

/**
 * Expandable project location and context card pinned at the top of the Board pane:
 * - Row 1: project mark, name, host/workspace scope, active git branch, context meter, chevron
 * - Row 2: shortened path, ahead/behind & uncommitted change count
 * - Drawer: full path, workspace details, git status, context breakdown and quick actions
 */
export function ProjectCard({
  sessionId,
  summary,
  projectPath = null,
}: {
  sessionId: string
  summary?: SessionSummary
  projectPath?: string | null
}) {
  const { t } = useTranslation(['board', 'bots'])
  const tokenUnit = useTokenUnit()
  const foldId = useId()
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [rowLayout, setRowLayout] = useState<{ wrapTags: boolean; overflowPx: number }>({
    wrapTags: false,
    overflowPx: 0,
  })
  const row1Ref = useRef<HTMLDivElement>(null)
  const markRef = useRef<HTMLSpanElement>(null)
  const nameRef = useRef<HTMLSpanElement>(null)
  const nameTrackRef = useRef<HTMLSpanElement>(null)
  const tagsRef = useRef<HTMLSpanElement>(null)
  const scopeRef = useRef<HTMLSpanElement>(null)
  const scopeTextRef = useRef<HTMLSpanElement>(null)
  const branchRef = useRef<HTMLSpanElement>(null)
  const branchTextRef = useRef<HTMLSpanElement>(null)
  const endRef = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])

  const isBotMain = summary?.origin === 'bot_main'
  const botRef = summary?.bot
  const botName = useBotsStore((s) =>
    isBotMain && botRef ? s.byId[botRef.botId]?.name : undefined,
  )
  const resolvedBotName = (botName ?? botRef?.botName ?? '').trim()
  const project = useProjectsStore((s) =>
    summary
      ? findProjectForSession(s.projects, summary)
      : projectPath
        ? findProjectForPath(s.projects, projectPath)
        : undefined,
  )
  const workFolder = summary ? sessionFolder(summary) : (projectPath ?? '')
  const baseProjectPath = summary?.projectPath ?? workFolder
  const hostId = workFolder ? hostOfPath(workFolder) : null
  const hostInfo = useHostInfo(hostId)
  const terminalAllowed = useTerminalAllowed(workFolder || null)
  const gitStatus = useGitStore(
    (s) =>
      (workFolder ? s.status[workFolder] : undefined) ??
      (summary ? s.status[summary.projectPath] : undefined),
  )
  const usage = useThreadsStore((s) =>
    summary ? (s.replicas[sessionId]?.state?.session.usage ?? null) : null,
  )
  const context = useThreadsStore((s) =>
    summary ? (s.replicas[sessionId]?.state?.session.context ?? null) : null,
  )

  const rawPath = hostPath(workFolder)
  const shortPath = shortenDisplayPath(rawPath)
  const folderName = basename(rawPath)
  const showFolder =
    !summary?.scratch &&
    !!project &&
    (projectFolders(project).length > 1 || project.path !== baseProjectPath)

  const projectName = isBotMain
    ? resolvedBotName
      ? t('bots:workbench.spaceNamed', { name: resolvedBotName })
      : t('project.isolatedWorkspace')
    : summary?.scratch
      ? t('project.noProject')
      : project
        ? showFolder && folderName !== project.name
          ? `${project.name} · ${folderName}`
          : project.name
        : folderName || rawPath

  const hostScope = hostId === null ? t('project.local') : hostInfo.name || hostId
  const workspaceKind = isBotMain
    ? t('project.botSpace')
    : summary?.worktree
      ? t('project.worktree')
      : t('project.mainWorkspace')
  // Bot 主对话不是 Git 仓库，收起态仅展示主机标签，避免误标为「主工作区」。
  const scopeText = isBotMain ? hostScope : `${hostScope} · ${workspaceKind}`
  const workspaceDetail = `${hostScope} · ${workspaceKind}`

  const branch = gitStatus?.head.branch ?? summary?.worktree?.branch ?? summary?.branch ?? null
  const ahead = gitStatus?.upstream?.ahead ?? gitStatus?.base?.ahead ?? 0
  const behind = gitStatus?.upstream?.behind ?? gitStatus?.base?.behind ?? 0
  const changes = gitStatus
    ? gitStatus.changes.staged +
      gitStatus.changes.unstaged +
      gitStatus.changes.untracked +
      gitStatus.changes.conflicted
    : 0

  const effectiveUsage = shownUsage(usage, context?.breakdown ?? null)
  const ctxPending = Boolean(effectiveUsage?.pending && effectiveUsage.size > 0)
  const ctx =
    effectiveUsage && effectiveUsage.size > 0 && !ctxPending
      ? contextSummary(effectiveUsage, null)
      : null
  const clampedPercent = ctx ? Math.min(100, Math.max(0, ctx.percent)) : null

  const gitDetailParts: string[] = []
  if (branch) gitDetailParts.push(branch)
  if (ahead > 0) gitDetailParts.push(t('project.ahead', { count: ahead }))
  if (behind > 0) gitDetailParts.push(t('project.behind', { count: behind }))
  if (changes > 0) gitDetailParts.push(t('project.gitChanges', { count: changes }))
  const gitDetail =
    gitDetailParts.length > 0
      ? gitDetailParts.join(' · ')
      : gitStatus?.repo
        ? t('project.clean')
        : null

  useLayoutEffect(() => {
    const row1 = row1Ref.current
    const mark = markRef.current
    const name = nameRef.current
    const nameTrack = nameTrackRef.current
    const tags = tagsRef.current
    const scope = scopeRef.current
    const scopeTextEl = scopeTextRef.current
    const end = endRef.current
    if (!row1 || !mark || !name || !nameTrack || !tags || !scope || !scopeTextEl || !end) return

    const measure = (): void => {
      const rowWidth = Math.floor(row1.getBoundingClientRect().width)
      if (rowWidth <= 0) return
      const rowGap = parseFloat(getComputedStyle(row1).columnGap) || 7
      const tagsGap = parseFloat(getComputedStyle(tags).columnGap) || 6
      const markWidth = Math.ceil(mark.getBoundingClientRect().width)
      const endWidth = Math.ceil(end.getBoundingClientRect().width)
      const nameNatural = Math.ceil(
        Math.max(nameTrack.getBoundingClientRect().width, nameTrack.scrollWidth),
      )
      const scopeWidth = measurePillWidth(scope, scopeTextEl)
      const branchEl = branchRef.current
      const branchTextEl = branchTextRef.current
      const branchWidth = branchEl && branchTextEl ? measurePillWidth(branchEl, branchTextEl) : 0
      const { wrapTags, overflowPx } = computeProjectCardRowLayout({
        rowWidth,
        rowGap,
        tagsGap,
        markWidth,
        nameNatural,
        scopeWidth,
        branchWidth,
        endWidth,
      })
      setRowLayout((current) =>
        current.wrapTags === wrapTags && current.overflowPx === overflowPx
          ? current
          : { wrapTags, overflowPx },
      )
    }

    measure()
    if (typeof ResizeObserver === 'undefined') return
    const resizeDefer = createShellResizeDeferrer(row1, measure)
    const observer = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      measure()
    })
    observer.observe(row1)
    observer.observe(nameTrack)
    observer.observe(scope)
    if (branchRef.current) observer.observe(branchRef.current)
    observer.observe(end)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [projectName, scopeText, branch, ctx?.percent, ctxPending])

  const nameStyle =
    rowLayout.overflowPx > 0
      ? ({
          '--kb-name-overflow': `${rowLayout.overflowPx}px`,
          '--kb-name-pan-dur': `${Math.max(3.2, Math.min(8, 2 + rowLayout.overflowPx / 28)).toFixed(2)}s`,
        } as CSSProperties)
      : undefined

  return (
    <div
      className="kb-project-card"
      data-open={open}
      data-wrap-tags={rowLayout.wrapTags ? 'true' : undefined}
    >
      <button
        type="button"
        className="kb-project-trigger"
        aria-expanded={open}
        aria-controls={foldId}
        onClick={() => setOpen((current) => !current)}
      >
        <div ref={row1Ref} className="kb-proj-row1">
          <span ref={markRef} className="kb-proj__mark">
            {summary?.worktree ? (
              <PaneIcon icon={WORKTREE_ICON} size={13} />
            ) : summary?.scratch ? (
              <PaneIcon icon={NO_PROJECT_ICON} size={13} />
            ) : (
              <ProjectMark
                icon={project?.icon}
                open
                repo={isProjectRepository(project)}
                size={15}
                folderSize={16}
              />
            )}
          </span>
          <span
            ref={nameRef}
            className="kb-proj__name"
            title={projectName}
            data-overflow={rowLayout.overflowPx > 0 ? 'true' : undefined}
            style={nameStyle}
          >
            <span ref={nameTrackRef} className="kb-proj__name-track">
              {projectName}
            </span>
          </span>
          <span ref={tagsRef} className="kb-proj__tags">
            <span ref={scopeRef} className="kb-proj__scope" title={scopeText}>
              <span ref={scopeTextRef} className="kb-proj__scope-text">
                {scopeText}
              </span>
            </span>
            {branch && (
              <span ref={branchRef} className="kb-proj__branch" title={branch}>
                <PaneIcon icon={GitBranchIcon} size={11} />
                <span ref={branchTextRef} className="kb-proj__branch-text">
                  {branch}
                </span>
              </span>
            )}
          </span>
          <span ref={endRef} className="kb-proj__end">
            {(ctx || ctxPending) && (
              <span
                className="kb-ctx-pill"
                data-level={ctx ? ctx.level : 'ok'}
                data-pending={ctxPending ? '' : undefined}
                title={t(ctxPending ? 'project.contextPendingTitle' : 'project.contextTitle')}
              >
                <span>{ctx ? `${ctx.percent}%` : '—'}</span>
                <span className="kb-meter" aria-hidden>
                  <span
                    className="kb-meter__fill"
                    style={{ width: `${ctx && clampedPercent !== null ? clampedPercent : 0}%` }}
                  />
                </span>
              </span>
            )}
            <PaneIcon icon={ArrowDown01Icon} size={12} className="kb-proj__chev" />
          </span>
        </div>

        {!isBotMain && (
          <div className="kb-proj-row2">
            <span className="kb-proj__path" title={rawPath}>
              {shortPath}
            </span>
          </div>
        )}
      </button>

      <Fold id={foldId} open={open}>
        <div className="kb-project-detail">
          <dl className="kb-facts kb-proj-facts">
            <dt>{t('project.fullPath')}</dt>
            <dd className="kb-proj-mono" title={rawPath}>
              {rawPath}
            </dd>
            <dt>{t('project.workspace')}</dt>
            <dd>{workspaceDetail}</dd>
            {gitDetail && (
              <>
                <dt>{t('project.gitStatus')}</dt>
                <dd>{gitDetail}</dd>
              </>
            )}
            {(ctx || ctxPending) && effectiveUsage && (
              <>
                <dt>{t('project.context')}</dt>
                {(() => {
                  const autoCompact =
                    ctx?.autoCompactWindow ??
                    (typeof effectiveUsage.autoCompactWindow === 'number' &&
                    Number.isFinite(effectiveUsage.autoCompactWindow) &&
                    effectiveUsage.autoCompactWindow > 0 &&
                    effectiveUsage.autoCompactWindow < effectiveUsage.size
                      ? effectiveUsage.autoCompactWindow
                      : null)
                  const detailTitle = [
                    ctx
                      ? `${exactCount(ctx.used)} / ${exactCount(ctx.cap)}`
                      : exactCount(effectiveUsage.size),
                    ...(autoCompact !== null
                      ? [t('project.contextAutoCompact', { size: exactCount(autoCompact) })]
                      : []),
                  ].join(' · ')
                  const detailText = [
                    ctx
                      ? t('project.contextDetail', {
                          percent: ctx.percent,
                          used: tokens(ctx.used, tokenUnit),
                          cap: tokens(ctx.cap, tokenUnit),
                        })
                      : t('project.contextPendingDetail', {
                          cap: tokens(effectiveUsage.size, tokenUnit),
                        }),
                    ...(autoCompact !== null
                      ? [t('project.contextAutoCompact', { size: tokens(autoCompact, tokenUnit) })]
                      : []),
                  ].join(' · ')
                  return <dd title={detailTitle}>{detailText}</dd>
                })()}
              </>
            )}
          </dl>
          <div className="kb-detail__acts">
            {gitStatus?.repo && (
              <Button
                variant="outline"
                size="xs"
                onClick={() => openGitPane(workFolder, { tab: 'changes', panel: sessionId })}
              >
                {t('project.openGit')}
              </Button>
            )}
            {terminalAllowed && (
              <Button variant="outline" size="xs" onClick={() => toggleTerminal(sessionId, true)}>
                {t('project.openTerminal')}
              </Button>
            )}
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                void navigator.clipboard.writeText(rawPath).then(() => setCopied(true))
              }}
            >
              <PaneIcon icon={copied ? Tick02Icon : Copy01Icon} size={12} />
              {t(copied ? 'project.pathCopied' : 'project.copyPath')}
            </Button>
          </div>
        </div>
      </Fold>
    </div>
  )
}
