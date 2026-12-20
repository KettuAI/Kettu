import { useCallback, useEffect, useMemo, useRef, type MouseEvent } from 'react'
import {
  DragDropProvider,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
} from '@dnd-kit/react'
import { isSortable, useSortable } from '@dnd-kit/react/sortable'
import { AtIcon, Cancel01Icon, FolderOpenIcon, Link01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { toast } from '@renderer/components/ui/toast'
import { PaneIcon, PanelButton } from '@renderer/features/shell/panel-button'
import { hostOfPath } from '@renderer/lib/host-paths'
import { agentName } from '@renderer/stores/agents'
import {
  asksBeforeClose,
  autoSaveFile,
  closeFileTab,
  closeFileTabsBatch,
  useFilesStore,
  type BatchCloseBlockedTab,
} from '@renderer/stores/files'
import { fileReviewTabId, useFileReviews } from '@renderer/stores/file-reviews'
import {
  docKey,
  keepDoc,
  moveFileTab,
  panelSession,
  selectFileTab,
  type FileDocTab,
} from '@renderer/stores/view'
import { finishFileComposerDrag, moveFileComposerDrag, startFileComposerDrag } from './file-drag'
import { useAnchoredFileHover } from './file-hover-anchor'
import { AnchoredFileHoverPopover } from './file-hover-popover'

// Match SplitDragProvider and FileTree: distance-only activation for mouse so dragging out feels immediate.
const pointerDefaults = PointerSensor.defaults.activationConstraints
const fileTabSensors = [
  PointerSensor.configure({
    activationConstraints: (event, source) => {
      const constraints =
        typeof pointerDefaults === 'function'
          ? pointerDefaults(event, Object.create(source, { handle: { value: undefined } }))
          : pointerDefaults
      return event.pointerType === 'mouse' ? constraints?.slice(1) : constraints
    },
  }),
  KeyboardSensor.configure({
    keyboardCodes: { ...KeyboardSensor.defaults.keyboardCodes, start: ['Space'] },
  }),
]
import { FileTypeIcon } from './file-type-icon'
import { mentionPaths, useComposerTarget } from './mention-lines'
import { copyPaths } from './operations'
import { folderOf, nameOf } from './paths'

interface FileTabBarProps {
  panel: string
  projectPath: string
  tabs: readonly FileDocTab[]
  activePath: string | null
  railOpen: boolean
  onToggleRail: () => void
  onSelectTab?: () => void
}

function tabFilePath(tab: FileDocTab): string {
  return tab.filePath ?? (tab.id.includes('\0') ? tab.id.slice(tab.id.indexOf('\0') + 1) : tab.id)
}

/**
 * The Files workspace's own tab strip (34 px): open files, reorderable by drag, draggable straight
 * into any visible session composer to attach `@file`, with the right file-rail toggle at the end.
 */
export function FileTabBar({
  panel,
  projectPath,
  tabs,
  activePath,
  railOpen,
  onToggleRail,
  onSelectTab,
}: FileTabBarProps) {
  const { t } = useTranslation(['files', 'composer', 'browser'])
  const hostId = hostOfPath(projectPath)
  const sessionId = panelSession(panel)
  const composerTarget = useComposerTarget(panel)
  const openFiles = useFilesStore((s) => s.open[projectPath])
  const reviews = useFileReviews(panel)
  const hover = useAnchoredFileHover()

  const reviewCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of reviews) {
      const key = fileReviewTabId(item)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }, [reviews])

  // Distinguish duplicate basenames by their parent folder name.
  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const tab of tabs) {
      const name = nameOf(tabFilePath(tab))
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    return counts
  }, [tabs])

  const switchTo = useCallback(
    (tab: FileDocTab) => {
      if (activePath && activePath !== tab.id) {
        void autoSaveFile(projectPath, activePath)
      }
      selectFileTab(panel, docKey(tab))
      onSelectTab?.()
    },
    [activePath, onSelectTab, panel, projectPath],
  )

  const requestClose = useCallback(
    (tab: FileDocTab) => {
      const open = useFilesStore.getState().open[projectPath]?.find((f) => f.path === tab.id)
      if ((open?.dirty || open?.saving) && !open.changedOnDisk && !open.agent) {
        void autoSaveFile(projectPath, tab.id).then((saved) => {
          if (saved) closeFileTab(panel, projectPath, tab.id)
          else if (!asksBeforeClose(panel, projectPath, tab.id)) {
            closeFileTab(panel, projectPath, tab.id)
          }
        })
        return
      }
      if (!asksBeforeClose(panel, projectPath, tab.id)) {
        closeFileTab(panel, projectPath, tab.id)
      }
    },
    [panel, projectPath],
  )

  const closeBatch = useCallback(
    (targets: readonly FileDocTab[]) => {
      if (targets.length === 0) return
      const namesByPath = new Map(targets.map((tab) => [tab.id, nameOf(tabFilePath(tab))]))
      void closeFileTabsBatch(
        panel,
        projectPath,
        targets.map((tab) => tab.id),
      ).then((result) => {
        if (result.focused) onSelectTab?.()
        if (result.blocked.length === 0) return
        const labelOf = (path: string) =>
          namesByPath.get(path) ??
          nameOf(path.includes('\0') ? path.slice(path.indexOf('\0') + 1) : path)
        const reasonOf = (item: BatchCloseBlockedTab): string =>
          item.reason === 'conflict'
            ? t('files:tabs.closeConflictReason')
            : (item.error ?? t('files:tabs.closeSaveFailedReason'))
        if (result.blocked.length === 1) {
          const item = result.blocked[0]!
          const description =
            item.reason === 'conflict'
              ? t('files:preview.changedOnDisk')
              : item.error
                ? t('files:preview.saveFailed', { message: item.error })
                : t('files:tabs.closeSaveFailed')
          toast(t('files:tabs.closeBlockedOne', { name: labelOf(item.path) }), undefined, {
            tone: 'warning',
            description,
          })
          return
        }
        const shown = result.blocked.slice(0, 2).map((item) =>
          t('files:tabs.closeBlockedItem', {
            name: labelOf(item.path),
            reason: reasonOf(item),
          }),
        )
        if (result.blocked.length > shown.length) {
          shown.push(
            t('files:tabs.closeBlockedMore', { count: result.blocked.length - shown.length }),
          )
        }
        toast(t('files:tabs.closeBlocked', { count: result.blocked.length }), undefined, {
          tone: 'warning',
          description: shown.join(' · '),
        })
      })
    },
    [onSelectTab, panel, projectPath, t],
  )

  const mention = useCallback(
    (tab: FileDocTab) => {
      if (!composerTarget) return
      const fileRoot = tab.root ?? projectPath
      const path = tabFilePath(tab)
      const displayPath =
        tab.root && tab.root !== projectPath
          ? `${nameOf(tab.root.replace(/\\/g, '/').replace(/\/+$/, ''))}/${path}`
          : undefined
      const missed = mentionPaths(composerTarget, fileRoot, [
        { path, folder: false, ...(displayPath ? { displayPath } : {}) },
      ])
      if (missed === 'no-composer') toast(t('files:tree.noComposer'))
      else if (missed === 'full') toast(t('composer:attachments.limit'))
    },
    [composerTarget, projectPath, t],
  )

  const onDragStart = (event: DragStartEvent) => {
    hover.clear()
    const data = event.operation.source?.data as
      { path?: string; root?: string; agent?: boolean } | undefined
    if (!data?.path || data.agent) return
    startFileComposerDrag(
      {
        sessionId: composerTarget?.draft ?? sessionId,
        projectPath: data.root ?? projectPath,
        entries: [{ path: data.path, folder: false }],
      },
      event.operation.position.current,
    )
  }

  const onDragMove = (event: DragMoveEvent) => {
    moveFileComposerDrag(event.to ?? event.operation.position.current)
  }

  const onDragEnd = (event: DragEndEvent) => {
    const droppedInComposer = finishFileComposerDrag(
      event.canceled,
      event.operation.position.current,
      (targetSessionId, targetProjectPath, entries) => {
        const missed = mentionPaths(targetSessionId, targetProjectPath, entries)
        if (missed === 'no-composer') toast(t('files:tree.noComposer'))
        else if (missed === 'full') toast(t('composer:attachments.limit'))
      },
    )
    if (droppedInComposer || event.canceled) return
    const source = event.operation.source ?? null
    if (!isSortable(source)) return
    const key = String(source.id)
    if (source.index !== source.initialIndex) {
      keepDoc(panel, key)
      moveFileTab(panel, key, source.index)
      return
    }
    const tab = tabs.find((other) => docKey(other) === key)
    if (tab && event.nativeEvent?.type.startsWith('pointer')) switchTo(tab)
  }

  return (
    <div className="kp-ftabs">
      <DragDropProvider
        sensors={fileTabSensors}
        onDragStart={onDragStart}
        onDragMove={onDragMove}
        onDragEnd={onDragEnd}
      >
        <div role="tablist" aria-label={t('files:tabs.stripLabel')} className="kp-ftabs__strip">
          {tabs.length === 0 ? (
            <span className="kp-ftabs__empty">{t('files:tabs.noneOpen')}</span>
          ) : (
            tabs.map((tab, index) => {
              const filePath = tabFilePath(tab)
              const name = nameOf(filePath)
              const note = (duplicateNames.get(name) ?? 0) > 1 ? nameOf(folderOf(filePath)) : ''
              const open = openFiles?.find((f) => f.path === tab.id)
              const dirty = !!open?.dirty
              const reviewCount = reviewCounts.get(tab.id) ?? 0
              const owner = tab.agent ? agentName(tab.agent.agentId, hostId) : null
              return (
                <FileTabItem
                  key={docKey(tab)}
                  tab={tab}
                  filePath={filePath}
                  index={index}
                  name={name}
                  note={note}
                  hostId={hostId}
                  owner={owner}
                  selected={tab.id === activePath}
                  dirty={dirty}
                  reviewCount={reviewCount}
                  canMention={!!composerTarget && !tab.agent}
                  canCopyRelative={!tab.agent}
                  onSelect={() => switchTo(tab)}
                  onKeep={() => keepDoc(panel, docKey(tab))}
                  onClose={() => requestClose(tab)}
                  onCloseOthers={
                    tabs.length > 1
                      ? () => closeBatch(tabs.filter((other) => other.id !== tab.id))
                      : null
                  }
                  onCloseRight={
                    index < tabs.length - 1 ? () => closeBatch(tabs.slice(index + 1)) : null
                  }
                  onMention={() => mention(tab)}
                  onCopyRelative={() => copyPaths(tab.root ?? projectPath, [filePath], true)}
                  onHoverEnter={(event) =>
                    hover.enter({
                      key: docKey(tab),
                      element: event.currentTarget,
                      source: tab.agent
                        ? { kind: 'agent', sessionId: tab.agent.sessionId, path: tab.id }
                        : { kind: 'project', projectPath: tab.root ?? projectPath, path: filePath },
                      path: filePath,
                      onOpen: tab.id !== activePath ? () => switchTo(tab) : null,
                    })
                  }
                  onHoverLeave={hover.leave}
                  onHoverClear={hover.clear}
                />
              )
            })
          )}
        </div>
        {/* Suppress dnd-kit's built-in DOM drag for normal file tabs; FileDragOverlay renders the pill. */}
        <DragOverlay
          dropAnimation={null}
          disabled={(source) => Boolean((source?.data as { agent?: boolean } | undefined)?.agent)}
        >
          {null}
        </DragOverlay>
        <AnchoredFileHoverPopover hover={hover} side="bottom" />
      </DragDropProvider>
      <div className="kp-ftabs__tools">
        <PanelButton
          label={railOpen ? t('files:rail.hide') : t('files:rail.show')}
          pressed={railOpen}
          onClick={onToggleRail}
        >
          <PaneIcon icon={FolderOpenIcon} size={15} />
        </PanelButton>
      </div>
    </div>
  )
}

function FileTabItem({
  tab,
  filePath,
  index,
  name,
  note,
  hostId,
  owner,
  selected,
  dirty,
  reviewCount,
  canMention,
  canCopyRelative,
  onSelect,
  onKeep,
  onClose,
  onCloseOthers,
  onCloseRight,
  onMention,
  onCopyRelative,
  onHoverEnter,
  onHoverLeave,
  onHoverClear,
}: {
  tab: FileDocTab
  filePath: string
  index: number
  name: string
  note: string
  hostId: string | null
  owner: string | null
  selected: boolean
  dirty: boolean
  reviewCount: number
  canMention: boolean
  canCopyRelative: boolean
  onSelect: () => void
  onKeep: () => void
  onClose: () => void
  onCloseOthers: (() => void) | null
  onCloseRight: (() => void) | null
  onMention: () => void
  onCopyRelative: () => void
  onHoverEnter: (event: MouseEvent<HTMLButtonElement>) => void
  onHoverLeave: () => void
  onHoverClear: () => void
}) {
  const { t } = useTranslation(['files', 'browser'])
  const button = useRef<HTMLButtonElement | null>(null)
  const { ref, handleRef, isDragging } = useSortable({
    id: docKey(tab),
    index,
    data: { path: filePath, root: tab.root, agent: !!tab.agent },
  })
  const setButton = useCallback(
    (element: HTMLButtonElement | null) => {
      button.current = element
      handleRef(element)
    },
    [handleRef],
  )

  useEffect(() => {
    if (selected) button.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [selected])

  const title = owner ? `${filePath}\n${t('files:tabs.agentFile', { agent: owner })}` : filePath

  return (
    <ContextMenu>
      <ContextMenuTrigger
        ref={ref}
        className="kp-ftab"
        data-selected={selected || undefined}
        data-preview={tab.preview || undefined}
        data-dragging={isDragging || undefined}
      >
        <button
          ref={setButton}
          type="button"
          role="tab"
          aria-selected={selected}
          title={title}
          onPointerEnter={onHoverEnter}
          onPointerLeave={onHoverLeave}
          onPointerDown={onHoverClear}
          onContextMenu={onHoverClear}
          onClick={() => {
            onHoverClear()
            onSelect()
          }}
          onDoubleClick={onKeep}
          onAuxClick={(event) => event.button === 1 && onClose()}
          className="kp-ftab__btn"
        >
          <span className="kp-ftab__icon">
            {tab.agent ? (
              <AgentMark agent={tab.agent.agentId} hostId={hostId} size={14} dot={null} />
            ) : (
              <FileTypeIcon path={filePath} projectPath={tab.root} className="size-3.5 shrink-0" />
            )}
          </span>
          <span className="kp-ftab__name">
            {name}
            {note && <span className="kp-ftab__note"> {note}</span>}
          </span>
          {reviewCount > 0 && (
            <span
              className="kp-ftab__count"
              title={t('files:review.pendingCount', { count: reviewCount })}
            >
              {reviewCount}
            </span>
          )}
          {dirty && (
            <span
              role="img"
              aria-label={t('files:preview.unsaved')}
              title={t('files:preview.unsaved')}
              className="kp-ftab__dirty"
            />
          )}
        </button>
        <button
          type="button"
          aria-label={t('browser:actions.closeTab', { name })}
          title={t('browser:actions.closeTab', { name })}
          onClick={(event) => {
            event.stopPropagation()
            onClose()
          }}
          onAuxClick={(event) => {
            if (event.button === 1) {
              event.stopPropagation()
              onClose()
            }
          }}
          className="kp-ftab__close"
        >
          <PaneIcon icon={Cancel01Icon} size={12} />
        </button>
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-44">
        {(canMention || canCopyRelative) && (
          <>
            {canMention && (
              <ContextMenuItem onClick={onMention}>
                <PaneIcon icon={AtIcon} size={15} />
                {t('files:tree.mention')}
              </ContextMenuItem>
            )}
            {canCopyRelative && (
              <ContextMenuItem onClick={onCopyRelative}>
                <PaneIcon icon={Link01Icon} size={15} />
                {t('files:tree.copyRelativePath')}
              </ContextMenuItem>
            )}
            <ContextMenuSeparator />
          </>
        )}
        <ContextMenuItem onClick={onClose}>{t('files:preview.closeTab')}</ContextMenuItem>
        {onCloseOthers && (
          <ContextMenuItem onClick={onCloseOthers}>{t('files:tabs.closeOthers')}</ContextMenuItem>
        )}
        {onCloseRight && (
          <ContextMenuItem onClick={onCloseRight}>{t('files:tabs.closeRight')}</ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}
