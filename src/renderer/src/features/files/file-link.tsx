import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react'
import {
  BrowserIcon,
  Download01Icon,
  File01Icon,
  FolderOpenIcon,
  Link01Icon,
  LinkSquare02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { IconGapProps } from '@shared/markdown-icon-link-gap'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { SessionIdContext } from '@renderer/features/session/media/grants'
import { BrowserIcon as DefaultBrowserIcon } from '@renderer/features/session/markdown/web-link'
import { fileManagerName, isMod, isWeb } from '@renderer/lib/platform'
import { openFile, revealFolder } from '@renderer/stores/files'
import { loadSiteIcons, useDefaultBrowser } from '@renderer/stores/site-icons'
import {
  canDownloadFromProject,
  downloadHostArchive,
  downloadHostFile,
  downloadProjectArchive,
  downloadProjectFile,
  transferHostIdOf,
} from '@renderer/stores/transfers'
import { isDetectedDirectory, type FilePreviewSource } from './file-hover-cache'
import {
  formatFileTarget,
  formatLineRange,
  normalizeLineRange,
  shouldReadAsText,
} from './file-hover-model'
import { FileHoverPreview } from './file-hover-preview'
import { fileLinkActions, fileLinkClickTarget } from './file-link-actions'
import { FileTypeIcon } from './file-type-icon'
import type { AgentFileRef, FileRef, OutsideFile } from './file-refs'
import { isHtmlFile, openHtmlInBrowser, previewHtml, useHtmlPreview } from './html-preview'
import {
  copyFilePathText,
  hostFilePath,
  locateOutsideFile,
  openFileInDefaultApp,
  showFileInManager,
  type LocalFileAccessScope,
} from './operations'
import { nameOf } from './paths'
import { useLocalWslDistroForPath } from './wsl-local'

/** An HTML file's page, in a tab of the session's browser or in the default one. */
interface PagePreview {
  inKettu: () => void
  inBrowser: () => void
}

/**
 * The chip both kinds of file reference draw, like the thread's links: the file's icon and name
 * over one line, with an interactive scrollable hover preview on hover-capable desktops. A plain
 * click opens it in Kettu's Files pane, and a Mod-click (Cmd on macOS, Ctrl elsewhere) opens a
 * local file with the system's default app. A right click offers to open with the default app and
 * show the file in the file manager, which only this computer's files can do, and to copy its path.
 * An HTML file's page can be previewed too: from a small button over the text after the chip while
 * it is hovered or focused, so the line never moves, and from the menu.
 */
function FileChip({
  path,
  line,
  endLine = null,
  folder = false,
  label: customLabel,
  projectPath,
  hostFile,
  localScope,
  previewSource,
  onOpen,
  onOpenEntry = null,
  onDetectedFolder,
  onDownload = null,
  page = null,
  'data-icon-gap-start': iconGapStart,
  'data-icon-gap-end': iconGapEnd,
}: {
  path: string
  line: number | null
  endLine?: number | null
  /** 是否以文件夹样式与交互渲染（文件夹图标、目录悬浮预览与文件树定位）。 */
  folder?: boolean
  /** Optional custom display text from a Markdown link; falls back to filename and line suffix. */
  label?: ReactNode
  projectPath: string
  /** The file's path as its host writes it, without any line suffix. */
  hostFile: string
  /** Optional host-verified root scope enforced when opening or revealing a local file. */
  localScope?: LocalFileAccessScope
  previewSource: FilePreviewSource
  onOpen: (() => void) | null
  onOpenEntry?: ((path: string, folder: boolean) => void) | null
  onDetectedFolder?: () => void
  onDownload?: (() => void) | null
  page?: PagePreview | null
} & IconGapProps) {
  const { t } = useTranslation('files')
  const [menuOpen, setMenuOpen] = useState(false)
  const [hoverOpen, setHoverOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  // A wrapped inline reference has a box per line; anchor the preview to the first line.
  const firstLine = useMemo(
    () => ({
      getBoundingClientRect: () =>
        triggerRef.current?.getClientRects()[0] ??
        triggerRef.current?.getBoundingClientRect() ??
        new DOMRect(),
      get contextElement() {
        return triggerRef.current ?? undefined
      },
    }),
    [],
  )
  const range = folder ? null : normalizeLineRange(line, endLine)
  const lineLabel = formatLineRange(range)
  const target = formatFileTarget(path, range)
  const wslDistro = useLocalWslDistroForPath(projectPath)
  const { localFile } = fileLinkActions({ projectPath, hostFile, web: isWeb, wslDistro })
  const handleMenuOpenChange = (next: boolean) => {
    setMenuOpen(next)
    if (next) setHoverOpen(false)
  }
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    setHoverOpen(false)
    if (fileLinkClickTarget({ localFile, mod: isMod(event) }) === 'default-app') {
      event.preventDefault()
      // 文件夹无法通过默认应用打开，Mod+点击改为在系统文件管理器中定位显示。
      if (folder) showFileInManager(localFile!, localScope)
      else openFileInDefaultApp(localFile!, localScope)
      return
    }
    if (onOpen) onOpen()
    else if (folder && localFile) showFileInManager(localFile, localScope)
  }
  const trigger = (
    <ContextMenuTrigger
      className="select-auto"
      render={
        <button
          ref={triggerRef}
          type="button"
          data-file-ref=""
          data-folder-ref={folder ? '' : undefined}
          data-icon-gap-start={!page ? iconGapStart : undefined}
          data-icon-gap-end={!page ? iconGapEnd : undefined}
          title={hoverOpen || menuOpen ? undefined : target}
          aria-label={t('link.open', { target })}
          onClick={handleClick}
        />
      }
    />
  )
  const label = (
    /* A button lays out as an inline block, so the line is drawn by an inline span inside it,
       at the same depth as a link's. */
    <span data-kettu-slot="link" className="thread-link">
      <FileTypeIcon
        path={path}
        folder={folder}
        className="relative -top-[1.5px] mr-1.5 inline-block size-4 align-middle"
      />
      {customLabel !== undefined ? (
        customLabel
      ) : (
        <>
          {nameOf(path)}
          {lineLabel && <span className="text-tertiary">:{lineLabel}</span>}
        </>
      )}
    </span>
  )
  const chip = (
    <ContextMenu open={menuOpen} onOpenChange={handleMenuOpenChange}>
      <FileHoverPreview
        source={previewSource}
        path={path}
        range={range}
        kind={folder ? 'folder' : 'file'}
        onOpen={onOpen}
        onOpenEntry={onOpenEntry}
        onDetectedFolder={onDetectedFolder}
        open={hoverOpen}
        onOpenChange={setHoverOpen}
        suppressed={menuOpen}
        anchor={firstLine}
        trigger={trigger}
      >
        {label}
      </FileHoverPreview>
      <ContextMenuContent className="min-w-56">
        {page && onOpen && <PageItems page={page} onOpen={onOpen} />}
        {localFile && (
          <>
            {!folder && (
              <ContextMenuItem onClick={() => openFileInDefaultApp(localFile, localScope)}>
                <HugeiconsIcon icon={LinkSquare02Icon} strokeWidth={1.9} aria-hidden />
                {t('preview.openWithDefault')}
              </ContextMenuItem>
            )}
            <ContextMenuItem onClick={() => showFileInManager(localFile, localScope)}>
              <HugeiconsIcon icon={FolderOpenIcon} strokeWidth={1.9} aria-hidden />
              {t('preview.showIn', { name: fileManagerName() })}
            </ContextMenuItem>
          </>
        )}
        {onDownload && (
          <ContextMenuItem onClick={onDownload}>
            <HugeiconsIcon icon={Download01Icon} strokeWidth={1.9} aria-hidden />
            {folder ? t('transfer.downloadZip') : t('transfer.download')}
          </ContextMenuItem>
        )}
        <ContextMenuItem onClick={() => copyFilePathText(hostFile)}>
          <HugeiconsIcon icon={Link01Icon} strokeWidth={1.9} aria-hidden />
          {t('tree.copyPath')}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
  if (!page) return chip
  return (
    <span className="ks-ref-page" data-icon-gap-start={iconGapStart} data-icon-gap-end={iconGapEnd}>
      {chip}
      <span className="ks-ref-page__dock">
        <Tooltip>
          <TooltipTrigger
            delay={500}
            render={
              <button
                type="button"
                className="ks-page-btn focus-ring"
                aria-label={t('htmlPreview.inKettu')}
                onClick={page.inKettu}
              />
            }
          >
            <HugeiconsIcon icon={BrowserIcon} size={13} strokeWidth={1.9} aria-hidden />
            {t('htmlPreview.preview')}
          </TooltipTrigger>
          <TooltipContent>{t('htmlPreview.inKettu')}</TooltipContent>
        </Tooltip>
      </span>
    </span>
  )
}

/** The menu's first items for an HTML file: its page in either browser, or its source. */
function PageItems({ page, onOpen }: { page: PagePreview; onOpen: () => void }) {
  const { t } = useTranslation('files')
  const browser = useDefaultBrowser()
  useEffect(loadSiteIcons, [])
  return (
    <>
      <ContextMenuItem onClick={page.inKettu}>
        <HugeiconsIcon icon={BrowserIcon} strokeWidth={1.9} aria-hidden />
        {t('htmlPreview.inKettu')}
      </ContextMenuItem>
      <ContextMenuItem onClick={page.inBrowser}>
        <DefaultBrowserIcon browser={browser} className="size-3.75" />
        {t('htmlPreview.inDefault')}
      </ContextMenuItem>
      <ContextMenuItem onClick={onOpen}>
        <HugeiconsIcon icon={File01Icon} strokeWidth={1.9} aria-hidden />
        {t('htmlPreview.openFile')}
      </ContextMenuItem>
      <ContextMenuSeparator />
    </>
  )
}

/**
 * A file reference in a reply, drawn like the thread's links: the file's icon and name over one
 * line, with a scrollable preview on hover on desktop. It opens the file in the Files pane at its
 * line.
 */
export function FileLink({
  file,
  label,
  excerpt,
  'data-icon-gap-start': iconGapStart,
  'data-icon-gap-end': iconGapEnd,
}: {
  file: FileRef & { projectPath: string }
  label?: ReactNode
  excerpt?: string | null
} & IconGapProps) {
  const sessionId = useContext(SessionIdContext)
  const fileRoot = file.root ?? file.projectPath
  const htmlPreviewAllowed = useHtmlPreview(sessionId, fileRoot)
  const targetKey = `${fileRoot}\0${file.path}`
  const [detectedFolderKey, setDetectedFolderKey] = useState<string | null>(null)
  const range = normalizeLineRange(file.line, file.endLine)
  const grantSessionId = file.granted && sessionId ? sessionId : undefined
  const previewSource = useMemo<FilePreviewSource>(
    () => ({
      kind: 'project',
      projectPath: fileRoot,
      path: file.path,
      ...(!file.folder && shouldReadAsText(file.path, range) && { asText: true }),
      ...(grantSessionId && { sessionId: grantSessionId }),
    }),
    [fileRoot, file.path, file.folder, range, grantSessionId],
  )
  const localScope = useMemo<LocalFileAccessScope>(
    () => ({
      projectPath: fileRoot,
      relativePath: file.path,
      ...(grantSessionId && { sessionId: grantSessionId }),
    }),
    [fileRoot, file.path, grantSessionId],
  )
  const isFolder =
    file.folder === true || detectedFolderKey === targetKey || isDetectedDirectory(previewSource)
  const previewable = !isFolder && !file.root && htmlPreviewAllowed && isHtmlFile(file.path)
  const rootOption = file.root ? { root: file.root } : undefined
  const folderOptions = {
    ...rootOption,
    ...(grantSessionId && { sessionId: grantSessionId }),
  }
  const openOptions = {
    preview: true,
    ...folderOptions,
    ...(file.granted && { granted: true }),
  }
  return (
    <FileChip
      path={file.path}
      line={file.line}
      endLine={file.endLine ?? null}
      folder={isFolder}
      label={label}
      projectPath={fileRoot}
      hostFile={hostFilePath(fileRoot, file.path)}
      localScope={localScope}
      previewSource={previewSource}
      onOpen={
        isFolder
          ? () => revealFolder(file.projectPath, file.path, folderOptions)
          : () =>
              openFile(file.projectPath, file.path, file.line, {
                ...openOptions,
                ...(excerpt && { excerpt: { text: excerpt } }),
              })
      }
      onOpenEntry={(entryPath, entryFolder) => {
        if (entryFolder) revealFolder(file.projectPath, entryPath, folderOptions)
        else openFile(file.projectPath, entryPath, null, openOptions)
      }}
      onDetectedFolder={() => setDetectedFolderKey(targetKey)}
      onDownload={
        canDownloadFromProject(fileRoot)
          ? isFolder
            ? () => void downloadProjectArchive(fileRoot, [file.path])
            : () => void downloadProjectFile(fileRoot, file.path)
          : null
      }
      page={
        previewable && sessionId
          ? {
              inKettu: () => void previewHtml(sessionId, file.path),
              inBrowser: () => void openHtmlInBrowser(sessionId, file.path),
            }
          : null
      }
      data-icon-gap-start={iconGapStart}
      data-icon-gap-end={iconGapEnd}
    />
  )
}

/** A link to a file or folder of the session agent's own folder, drawn the same; files open read-only. */
export function AgentFileLink({
  file,
  label,
  'data-icon-gap-start': iconGapStart,
  'data-icon-gap-end': iconGapEnd,
}: { file: AgentFileRef; label?: ReactNode } & IconGapProps) {
  const targetKey = `${file.sessionId}\0${file.path}`
  const [detectedFolderKey, setDetectedFolderKey] = useState<string | null>(null)
  const previewSource = useMemo<FilePreviewSource>(
    () => ({ kind: 'agent', sessionId: file.sessionId, path: file.path }),
    [file.sessionId, file.path],
  )
  const isFolder =
    file.folder === true || detectedFolderKey === targetKey || isDetectedDirectory(previewSource)
  return (
    <FileChip
      path={file.path}
      line={file.line}
      endLine={file.endLine ?? null}
      folder={isFolder}
      label={label}
      projectPath={file.projectPath}
      hostFile={file.path}
      previewSource={previewSource}
      onOpen={
        isFolder
          ? null
          : () =>
              openFile(file.projectPath, file.path, file.line, {
                preview: true,
                agent: { sessionId: file.sessionId, agentId: file.agentId },
              })
      }
      onDetectedFolder={() => setDetectedFolderKey(targetKey)}
      onDownload={(() => {
        if (!canDownloadFromProject(file.projectPath)) return null
        const hostId = transferHostIdOf(file.projectPath)
        if (!hostId) return null
        return isFolder
          ? () => void downloadHostArchive(hostId, [file.path])
          : () => void downloadHostFile(hostId, file.path)
      })()}
      data-icon-gap-start={iconGapStart}
      data-icon-gap-end={iconGapEnd}
    />
  )
}

/**
 * A file or folder outside the session's folders. It has no preview and never opens: a click, with
 * or without a modifier, selects it in the file manager, or copies its path when it is on another
 * computer.
 */
export function OutsideFileLink({
  file,
  label,
  'data-icon-gap-start': iconGapStart,
  'data-icon-gap-end': iconGapEnd,
}: { file: OutsideFile; label?: ReactNode } & IconGapProps) {
  const { t } = useTranslation('files')
  const { path, folder, remote } = file
  const range = normalizeLineRange(file.line, file.endLine)
  const lineLabel = formatLineRange(range)
  const showIn = t('preview.showIn', { name: fileManagerName() })
  const copy = () => copyFilePathText(path)
  const locate = () => locateOutsideFile(path)
  return (
    <ContextMenu>
      <ContextMenuTrigger
        className="select-auto"
        render={
          <button
            type="button"
            data-file-ref=""
            data-folder-ref={folder ? '' : undefined}
            data-icon-gap-start={iconGapStart}
            data-icon-gap-end={iconGapEnd}
            title={`${formatFileTarget(path, range)}\n${t('link.outside')}`}
            aria-label={`${remote ? t('tree.copyPath') : showIn}: ${path} (${t('link.outside')})`}
            onClick={remote ? copy : locate}
          />
        }
      >
        <span data-kettu-slot="link" className="thread-link">
          <FileTypeIcon
            path={path}
            folder={folder}
            className="relative -top-[1.5px] mr-1.5 inline-block size-4 align-middle"
          />
          {label ?? (
            <>
              {nameOf(path)}
              {lineLabel && <span className="text-tertiary">:{lineLabel}</span>}
            </>
          )}
        </span>
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-56">
        <ContextMenuGroup>
          <ContextMenuLabel>{t('link.outside')}</ContextMenuLabel>
          {!remote && (
            <ContextMenuItem onClick={locate}>
              <HugeiconsIcon icon={FolderOpenIcon} strokeWidth={1.9} aria-hidden />
              {showIn}
            </ContextMenuItem>
          )}
          <ContextMenuItem onClick={copy}>
            <HugeiconsIcon icon={Link01Icon} strokeWidth={1.9} aria-hidden />
            {t('tree.copyPath')}
          </ContextMenuItem>
        </ContextMenuGroup>
      </ContextMenuContent>
    </ContextMenu>
  )
}
