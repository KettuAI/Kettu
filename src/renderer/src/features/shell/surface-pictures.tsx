// The small pictures on the cards of the empty side panel. Files, Git and Artifacts show what the
// session has, or blank paper; the other kinds are drawn.

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { ArtifactSummary } from '@shared/artifacts'
import type { ChangedFile } from '@shared/git'
import { cacheHitShare, type ModelRequestsPage } from '@shared/model-requests'
import { KIND_ICON } from '@renderer/features/artifacts/kinds'
import { artifactKind } from '@renderer/features/artifacts/model'
import { useThumbnail } from '@renderer/features/artifacts/thumbnails'
import { ChangeBadge } from '@renderer/features/files/change-badge'
import { useFileChanges } from '@renderer/features/files/changes'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { useShownFileLists } from '@renderer/features/files/use-shown-file-lists'
import { useChanges } from '@renderer/features/git/use-git-data'
import { host } from '@renderer/lib/host'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import { useFilesStore } from '@renderer/stores/files'
import { useGitStore } from '@renderer/stores/git'
import { useThreadsStore } from '@renderer/stores/threads'
import { panelSession } from '@renderer/stores/view'
import { PaneIcon } from './panel-button'
import { changeSquares, changedLines, topLines, type FileLine } from './surface-picture-lines'
import { useArtifactChoices } from './surface-rows'

export type PictureId =
  'terminal' | 'browser' | 'side' | 'files' | 'git' | 'artifacts' | 'requests' | 'devices'

/** How many of the changed files the Git card lists. */
const LISTED_CHANGES = 2
/** How many sheets the Artifacts card fans out. */
const SHEETS = 3

/** A sheet with nothing on it yet. */
function BlankPaper() {
  return (
    <span className="ksc-paper ksc-blank">
      <i />
      <i />
      <i />
    </span>
  )
}

function TerminalPicture({ folder }: { folder: string | null }) {
  return (
    <span className="ksc-paper ksc-term">
      {folder && <span className="ksc-term__folder">{folder}</span>}
      <span>
        <b>❯</b>
        <i />
      </span>
    </span>
  )
}

function BrowserPicture() {
  return (
    <span className="ksc-paper ksc-web">
      <span className="ksc-web__bar">
        <i />
        <i />
        <i />
        <b />
      </span>
      <span className="ksc-web__page">
        <i />
        <i />
        <i />
      </span>
    </span>
  )
}

function SidePicture() {
  return (
    <>
      <span className="ksc-paper ksc-main">
        <i className="w-[44%]" />
        <i className="w-[36%]" />
        <i className="w-[40%]" />
      </span>
      <span className="ksc-mini">
        <i />
        <i className="w-[88%]" />
        <i className="w-[64%]" />
      </span>
    </>
  )
}

interface RequestPreviewRow {
  id: string
  label: string
  hit: number | null
}

interface RequestsPreview {
  segments: { cacheRead: number; cacheWrite: number; other: number } | null
  rows: RequestPreviewRow[]
}

const requestsPreviewCache = new Map<string, { stamp: string; preview: RequestsPreview | null }>()

function summarizeRequestsPage(page: ModelRequestsPage | null): RequestsPreview | null {
  if (!page || page.turns.length === 0) return null
  const all = page.turns.flatMap((turn) => turn.requests)
  if (all.length === 0) return null
  let cacheRead = 0
  let cacheWrite = 0
  let other = 0
  for (const req of all) {
    cacheRead += req.tokens.cacheRead ?? 0
    cacheWrite += req.tokens.cacheWrite ?? 0
    other += (req.tokens.input ?? 0) + (req.tokens.output ?? 0)
  }
  const rows = all.slice(-3).map((req) => {
    const first = req.actions[0]
    const label = first?.label || req.model || ''
    return { id: req.id, label, hit: cacheHitShare(req.tokens) }
  })
  const total = cacheRead + cacheWrite + other
  return {
    segments: total > 0 ? { cacheRead, cacheWrite, other } : null,
    rows,
  }
}

function RequestsPicture({ panel }: { panel: string }) {
  const { t } = useTranslation('requests')
  const sessionId = panelSession(panel)
  const stamp = useThreadsStore((s) => {
    const session = sessionId ? s.replicas[sessionId]?.state?.session : undefined
    return [session?.status, session?.lastRequest?.at, session?.lastRequest?.output].join('|')
  })
  const [loaded, setLoaded] = useState<{
    sessionId: string
    preview: RequestsPreview | null
  } | null>(null)

  useEffect(() => {
    if (!sessionId) return
    const existing = requestsPreviewCache.get(sessionId)
    if (existing && existing.stamp === stamp) return
    let cancelled = false
    void host('sessions.modelRequests', { sessionId })
      .then((page) => {
        if (cancelled) return
        const next = summarizeRequestsPage(page)
        requestsPreviewCache.set(sessionId, { stamp, preview: next })
        setLoaded({ sessionId, preview: next })
      })
      .catch(() => {
        if (!cancelled) setLoaded({ sessionId, preview: null })
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, stamp])

  const cached = sessionId ? requestsPreviewCache.get(sessionId) : undefined
  const preview = !sessionId
    ? null
    : loaded?.sessionId === sessionId
      ? loaded.preview
      : (cached?.preview ?? null)

  if (!preview || preview.rows.length === 0) return <BlankPaper />
  return (
    <span className="ksc-paper ksc-req">
      {preview.segments && (
        <span className="ksc-req__bar">
          {preview.segments.cacheRead > 0 && (
            <i style={{ flex: preview.segments.cacheRead }} data-seg="read" />
          )}
          {preview.segments.cacheWrite > 0 && (
            <i style={{ flex: preview.segments.cacheWrite }} data-seg="write" />
          )}
          {preview.segments.other > 0 && (
            <i style={{ flex: preview.segments.other }} data-seg="other" />
          )}
        </span>
      )}
      {preview.rows.map((row) => {
        const tone =
          row.hit === null ? undefined : row.hit >= 0.8 ? 'good' : row.hit >= 0.4 ? 'warn' : 'bad'
        return (
          <span key={row.id}>
            <span className="ksc-name">{row.label || t('action.reply')}</span>
            {row.hit !== null && <em data-tone={tone}>{Math.round(row.hit * 100)}%</em>}
          </span>
        )
      })}
    </span>
  )
}

function DevicesPicture() {
  const apps = Array.from({ length: 6 }, (_, index) => <i key={index} />)
  return (
    <span className="ksc-devices">
      <span className="ksc-tablet">{apps}</span>
      <span className="ksc-phone">{apps}</span>
    </span>
  )
}

function FilesPicture({ projectPath }: { projectPath: string }) {
  useShownFileLists([projectPath])
  const paths = useFilesStore((s) => s.byProject[projectPath]?.paths)
  const { byPath } = useFileChanges(projectPath)
  const lines = useMemo<FileLine[]>(
    () => (byPath.size > 0 ? changedLines(byPath) : topLines(paths ?? [])),
    [byPath, paths],
  )
  if (lines.length === 0) return <BlankPaper />
  return (
    <span className="ksc-paper ksc-files">
      {lines.map((line) => (
        <span key={line.path} data-inside={line.inside || undefined}>
          <FileTypeIcon
            path={line.path}
            folder={line.folder}
            open={line.folder && !!line.open}
            projectPath={projectPath}
            className="size-3.5"
          />
          <span className="ksc-name">{line.name}</span>
          {line.status && <ChangeBadge status={line.status} className="ksc-files__badge" />}
        </span>
      ))}
    </span>
  )
}

function ChangeLine({ file }: { file: ChangedFile }) {
  const { added, removed } = changeSquares(file.insertions, file.deletions)
  return (
    <span>
      <span className="ksc-name">{file.path.slice(file.path.lastIndexOf('/') + 1)}</span>
      <span className="ksc-squares">
        {Array.from({ length: 5 }, (_, index) => (
          <i
            key={index}
            data-change={index < added ? 'added' : index < added + removed ? 'removed' : undefined}
          />
        ))}
      </span>
    </span>
  )
}

function GitPicture({ projectPath }: { projectPath: string }) {
  const { t } = useTranslation('shell')
  const inRepo = useGitStore((s) => !!s.status[projectPath]?.repo)
  const branch = useGitStore((s) => {
    const head = s.status[projectPath]?.head
    return head?.branch ?? head?.oid?.slice(0, 7) ?? null
  })
  const { data } = useChanges(projectPath, inRepo)
  if (!inRepo) return <BlankPaper />
  return (
    <span className="ksc-paper ksc-git">
      {branch && (
        <span>
          <span className="ksc-name ksc-git__branch">{branch}</span>
        </span>
      )}
      {data?.slice(0, LISTED_CHANGES).map((file) => (
        <ChangeLine key={file.path} file={file} />
      ))}
      {data?.length === 0 && (
        <span className="ksc-git__clean">{t('surfaces.cards.noChanges')}</span>
      )}
    </span>
  )
}

function ArtifactSheet({ artifact }: { artifact: ArtifactSummary }) {
  const thumbnail = useThumbnail(artifact, true)
  const kind = artifactKind(artifact)
  if (thumbnail.state === 'ready') return <img src={thumbnail.src} alt="" draggable={false} />
  return thumbnail.state === 'failed' ? <PaneIcon icon={KIND_ICON[kind]} size={20} /> : null
}

function ArtifactsPicture({ panel }: { panel: string }) {
  const choices = useArtifactChoices(panel)
  const list = useArtifactsStore((s) => s.list)
  const shown = choices.slice(0, SHEETS).flatMap((choice) => {
    const summary = list?.find((other) => other.id === choice.id)
    return summary ? [summary] : []
  })
  return (
    <span className="ksc-sheets">
      {Array.from({ length: SHEETS }, (_, index) => {
        const artifact = shown[index]
        return (
          <span key={artifact?.id ?? index} className="ksc-sheet">
            {artifact ? <ArtifactSheet artifact={artifact} /> : index === 0 && <BlankPaper />}
          </span>
        )
      })}
    </span>
  )
}

/** The picture of a kind. One that cannot be opened now shows nothing of the project. */
export function SurfacePicture({
  id,
  off,
  panel,
  projectPath,
}: {
  id: PictureId
  off: boolean
  panel: string
  projectPath: string | null
}) {
  let picture: ReactNode
  if (id === 'terminal') {
    const folder = projectPath?.split(/[\\/]/).filter(Boolean).at(-1) ?? null
    picture = <TerminalPicture folder={off ? null : folder} />
  } else if (id === 'browser') picture = <BrowserPicture />
  else if (id === 'side') picture = <SidePicture />
  else if (id === 'devices') picture = <DevicesPicture />
  else if (id === 'artifacts') picture = <ArtifactsPicture panel={panel} />
  else if (off) picture = <BlankPaper />
  else if (id === 'requests') picture = <RequestsPicture panel={panel} />
  else if (projectPath === null) picture = <BlankPaper />
  else if (id === 'files') picture = <FilesPicture projectPath={projectPath} />
  else picture = <GitPicture projectPath={projectPath} />
  return (
    <span className="ksc-picture" data-kind={id} aria-hidden>
      {picture}
    </span>
  )
}
