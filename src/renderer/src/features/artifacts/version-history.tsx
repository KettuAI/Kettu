import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Globe02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ArtifactChanges } from '@shared/artifact-changes'
import type { CommentBatch } from '@shared/artifact-comments'
import { selectHistoryVersion } from '@shared/artifact-compare'
import type { VersionSummary } from '@shared/artifacts'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { identityOf } from '@renderer/features/account/model'
import { useAccountStore } from '@renderer/stores/account'
import { useSettingsStore } from '@renderer/stores/settings'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { longAgo } from '@renderer/lib/format'
import { BoundedMap } from '@renderer/lib/bounded-map'
import { host } from '@renderer/lib/host'
import { pageGlide } from '@renderer/lib/row-glide'
import { useNow } from '@renderer/lib/use-now'
import { setViewerState } from '@renderer/stores/artifact-viewer'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { artifactSharing, useArtifactRecord } from './artifact-host'
import { changeLine, changesLabel } from './change-words'
import { walks } from './change-walk'
import type { ChangeWalk } from './use-change-walk'
import { CardHead } from './tool-parts'
import { useAuthor, versionNote } from './use-versions'

const glideVersions = pageGlide('.k-vt-ver', '[aria-current]')

/** The most rows whose changes are read. */
const READ_ROWS = 40

/** What a version range changed between `from` and `to`, read once per artifact and pair. */
const changesRead = new BoundedMap<string, Promise<ArtifactChanges | null>>(64)

function changesOf(
  id: string,
  version: number,
  from = version - 1,
): Promise<ArtifactChanges | null> {
  const key = `${id}:${from}:${version}`
  let read = changesRead.get(key)
  if (!read) {
    read = host('artifacts.changes', { id, from, to: version }).then(
      ({ changes }) => changes,
      () => null,
    )
    changesRead.set(key, read)
  }
  return read
}

/** A row: one version, a run of user edits, or all versions written for one comment batch. */
type Row =
  | { kind: 'one'; version: VersionSummary }
  | { kind: 'run'; versions: VersionSummary[] }
  | { kind: 'batch'; batchId: string; batch: CommentBatch | null; versions: VersionSummary[] }

function historyRowsOf(
  versions: readonly VersionSummary[],
  batches?: readonly CommentBatch[],
): Row[] {
  const batchById = new Map((batches ?? []).map((b) => [b.id, b]))
  const rows: Row[] = []
  for (const v of versions) {
    const last = rows.at(-1)
    if (v.batchId) {
      if (last?.kind === 'batch' && last.batchId === v.batchId) {
        rows[rows.length - 1] = { ...last, versions: [...last.versions, v] }
        continue
      }
      rows.push({
        kind: 'batch',
        batchId: v.batchId,
        batch: batchById.get(v.batchId) ?? null,
        versions: [v],
      })
      continue
    }
    const mine = v.author === null && v.note === null
    if (mine && last) {
      const lastMine =
        last.kind === 'run' ||
        (last.kind === 'one' && last.version.author === null && last.version.note === null)
      if (lastMine) {
        const run = last.kind === 'run' ? last.versions : [last.version]
        rows[rows.length - 1] = { kind: 'run', versions: [...run, v] }
        continue
      }
    }
    rows.push({ kind: 'one', version: v })
  }
  return rows
}

/**
 * The History card: every version, newest first, with who wrote it, its note, when, and what it
 * changed; the latest and the published one marked, and a run of the user's own edits folded.
 * A click shows that version in place; the arrow keys walk them. Under the version whose changes the
 * viewer walks it says what they are and goes through them one by one.
 */
export function VersionHistory({
  id,
  versions,
  batches,
  error,
  shown,
  published,
  changes,
  walk,
  onStep,
  onPick,
}: {
  id: string
  versions: VersionSummary[] | null
  batches?: readonly CommentBatch[]
  error: string | null
  /** The version on screen, or null for the latest. */
  shown: number | null
  /** The version the published page shows. */
  published: number | null
  /** Whether the host compares versions. */
  changes: boolean
  walk: ChangeWalk | null
  onStep: (direction: 1 | -1) => void
  onPick: (version: number) => void
}) {
  const { t } = useTranslation('artifacts')
  const head = versions?.[0]?.version ?? null
  const on = shown ?? head
  const rows = useMemo(
    () => (versions ? historyRowsOf(versions, batches) : []),
    [versions, batches],
  )
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set())
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => glideVersions(list.current), [])

  useEffect(() => {
    list.current
      ?.querySelector('[aria-current="true"]')
      ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [on])

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (!versions || on === null || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
    const at = versions.findIndex((v) => v.version === on)
    const next = versions[at + (event.key === 'ArrowDown' ? 1 : -1)]
    if (!next) return
    event.preventDefault()
    onPick(next.version)
    requestAnimationFrame(() =>
      list.current?.querySelector<HTMLElement>(`[data-version="${next.version}"]`)?.focus(),
    )
  }

  return (
    <aside aria-label={t('history.title')} className="k-av-side k-vt-card">
      <CardHead
        title={t('history.title')}
        count={versions ? t('history.count', { count: versions.length }) : undefined}
      />
      <div ref={list} role="list" className="k-vt-list k-vt-hist" onKeyDown={onKeyDown}>
        {error && !versions && <p className="k-av-error k-vt-pad">{error}</p>}
        {!versions && !error && (
          <div aria-busy className="k-av-side__wait k-vt-pad">
            <Skeleton className="h-3 w-40" />
            <Skeleton className="h-3 w-28" />
            <Skeleton className="h-3 w-36" />
          </div>
        )}
        {rows.map((row, i) => {
          if (row.kind === 'one') {
            return (
              <Fragment key={row.version.version}>
                <VersionRow
                  id={id}
                  version={row.version}
                  current={row.version.version === head}
                  published={row.version.version === published}
                  on={row.version.version === on}
                  changes={changes && i < READ_ROWS && walk?.range.to !== row.version.version}
                  onPick={onPick}
                />
                {walk?.range.to === row.version.version && (
                  <ChangeSteps walk={walk} onStep={onStep} />
                )}
              </Fragment>
            )
          }
          if (row.kind === 'batch') {
            const first = row.versions[0]!
            const oldest = row.versions.at(-1)!
            const expanded = open.has(first.version)
            const inside = row.versions.some((v) => v.version === on)
            const count = row.batch?.items.length ?? row.versions.length
            const title = row.batch?.note?.trim() || t('history.addressedComments', { count })
            const fromVersion = row.batch?.beforeVersion ?? Math.max(1, oldest.version - 1)
            const range =
              row.versions.length > 1 ? `v${oldest.version}–v${first.version}` : undefined
            return (
              <div
                key={`batch-${row.batchId}-${first.version}`}
                role="listitem"
                className="k-vt-run"
              >
                <VersionRow
                  id={id}
                  version={first}
                  title={title}
                  current={first.version === head}
                  published={row.versions.some((v) => v.version === published)}
                  on={first.version === on || (!expanded && inside)}
                  changes={changes && i < READ_ROWS && walk?.range.to !== first.version}
                  fromVersion={fromVersion}
                  range={range}
                  onPick={onPick}
                />
                {walk?.range.to === first.version && <ChangeSteps walk={walk} onStep={onStep} />}
                {row.versions.length > 1 && (
                  <button
                    type="button"
                    aria-expanded={expanded}
                    className="k-vt-run__toggle"
                    onClick={() =>
                      setOpen((was) => {
                        const next = new Set(was)
                        if (next.has(first.version)) next.delete(first.version)
                        else next.add(first.version)
                        return next
                      })
                    }
                  >
                    <Icon icon={ArrowDown01Icon} size={12} />
                    {expanded
                      ? t('history.foldBatch')
                      : t('history.showBatch', { count: row.versions.length })}
                  </button>
                )}
                {expanded &&
                  row.versions.map((v) => (
                    <VersionRow
                      key={v.version}
                      id={id}
                      version={v}
                      nested
                      current={v.version === head}
                      published={v.version === published}
                      on={v.version === on}
                      changes={changes}
                      onPick={onPick}
                    />
                  ))}
              </div>
            )
          }
          const first = row.versions[0]!
          const expanded = open.has(first.version)
          const inside = row.versions.some((v) => v.version === on)
          return (
            <div key={`run-${first.version}`} role="listitem" className="k-vt-run">
              <VersionRow
                id={id}
                version={first}
                title={t('history.yourEdits')}
                current={first.version === head}
                published={row.versions.some((v) => v.version === published)}
                on={first.version === on || (!expanded && inside)}
                changes={false}
                range={`v${row.versions.at(-1)!.version}–v${first.version}`}
                onPick={onPick}
              />
              <button
                type="button"
                aria-expanded={expanded}
                className="k-vt-run__toggle"
                onClick={() =>
                  setOpen((was) => {
                    const next = new Set(was)
                    if (next.has(first.version)) next.delete(first.version)
                    else next.add(first.version)
                    return next
                  })
                }
              >
                <Icon icon={ArrowDown01Icon} size={12} />
                {expanded
                  ? t('history.fold')
                  : t('history.showRun', { count: row.versions.length })}
              </button>
              {expanded &&
                row.versions.map((v) => (
                  <VersionRow
                    key={v.version}
                    id={id}
                    version={v}
                    nested
                    current={v.version === head}
                    published={v.version === published}
                    on={v.version === on}
                    changes={changes}
                    onPick={onPick}
                  />
                ))}
            </div>
          )
        })}
      </div>
      <p className="k-vt-foot__note k-vt-hist__note">{t('history.restoreNote')}</p>
    </aside>
  )
}

/** What changed, and the way through its places: one by one, or to the only one. */
function ChangeSteps({ walk, onStep }: { walk: ChangeWalk; onStep: (direction: 1 | -1) => void }) {
  const { t } = useTranslation('artifacts')
  const { range, changes, places, at } = walk
  const said = changesLabel(changes)
  return (
    <div role="group" aria-label={t('history.changed')} className="k-vt-steps">
      <span className="k-vt-steps__said">
        {range.since ? t('sheet.changedSince', { changes: said, version: range.from }) : said}
      </span>
      {walks(places) ? (
        <>
          <button
            type="button"
            className="k-vt-steps__btn"
            aria-label={t('sheet.previousChange')}
            title={t('sheet.previousChange')}
            onClick={() => onStep(-1)}
          >
            <Icon icon={ArrowLeft01Icon} size={16} />
          </button>
          <span className="k-vt-steps__at" aria-live="polite">
            {t('sheet.changeAt', { number: at === null ? '–' : at + 1, count: places.length })}
          </span>
          <button
            type="button"
            className="k-vt-steps__btn"
            aria-label={t('sheet.nextChange')}
            title={t('sheet.nextChange')}
            onClick={() => onStep(1)}
          >
            <Icon icon={ArrowRight01Icon} size={16} />
          </button>
        </>
      ) : (
        places.length === 1 && (
          <button type="button" className="k-vt-steps__btn" data-text="" onClick={() => onStep(1)}>
            {t('history.goToChange')}
          </button>
        )
      )}
    </div>
  )
}

function VersionRow({
  id,
  version,
  title,
  current,
  published,
  on,
  changes,
  fromVersion,
  nested = false,
  range,
  onPick,
}: {
  id: string
  version: VersionSummary
  title?: string
  current: boolean
  published: boolean
  on: boolean
  changes: boolean
  fromVersion?: number
  nested?: boolean
  range?: string
  onPick: (version: number) => void
}) {
  const { t } = useTranslation('artifacts')
  const now = useNow()
  const author = useAuthor(id)
  const accountStatus = useAccountStore((s) => s.status)
  const hideAccount = useSettingsStore((s) => s.settings.privacy.hideAccount)
  const identity = useMemo(() => identityOf(accountStatus), [accountStatus])
  const session = useSessionsStore((s) =>
    version.author === null ? null : (s.byId[version.author] ?? null),
  )
  const [line, setLine] = useState<string | null>(null)
  const compareFrom = fromVersion ?? version.version - 1
  useEffect(() => {
    if (!changes || version.version < 2 || compareFrom >= version.version) return
    let live = true
    void changesOf(id, version.version, compareFrom).then((found) => {
      if (live) setLine(found ? changeLine(found) : null)
    })
    return () => {
      live = false
    }
  }, [id, version.version, compareFrom, changes])

  return (
    <button
      type="button"
      role={nested ? undefined : 'listitem'}
      data-version={version.version}
      data-nested={nested || undefined}
      aria-current={on || undefined}
      onClick={() => onPick(version.version)}
      className="k-vt-ver"
    >
      <span className="k-vt-ver__mark" aria-hidden>
        {session ? (
          <AgentMark agent={session.agentId} size={16} hostId={hostOfSession(session)} />
        ) : version.author === null ? (
          identity.avatar && !hideAccount ? (
            <img
              src={identity.avatar}
              alt=""
              draggable={false}
              className="size-4 rounded-full object-cover"
            />
          ) : (
            <span className="k-vt-you" />
          )
        ) : (
          <span className="k-vt-unknown" />
        )}
      </span>
      <span className="k-vt-ver__text">
        <span className="k-vt-ver__top">
          <b title={title ?? versionNote(version.note, t) ?? author(version.author)}>
            {title ?? versionNote(version.note, t) ?? author(version.author)}
          </b>
          {current && (
            <span className="k-vt-tag" data-tone="info">
              {t('history.current')}
            </span>
          )}
          {published && (
            <span className="k-vt-pub" title={t('history.publishedHere')}>
              <Icon icon={Globe02Icon} size={14} />
            </span>
          )}
        </span>
        <span className="k-vt-ver__line">
          {range ?? t('viewer.version', { version: version.version })} ·{' '}
          {longAgo(version.createdAt, now)}
        </span>
        {line && <span className="k-vt-ver__line k-vt-ver__changes">{line}</span>}
      </span>
    </button>
  )
}

/** The History card, with what the host keeps for it. */
export function HistoryCard({
  id,
  versions,
  batches,
  error,
  shown,
  head,
  walk,
  onStep,
}: {
  id: string
  versions: VersionSummary[] | null
  batches?: readonly CommentBatch[]
  error: string | null
  shown: number | null
  head: number | null
  walk: ChangeWalk | null
  onStep: (direction: 1 | -1) => void
}) {
  const changes = useArtifactRecord(id, 'changes')
  const published = artifactSharing(id).useSharingStore(
    (s) => s.status?.published.find((page) => page.id === id)?.version ?? null,
  )
  return (
    <VersionHistory
      id={id}
      versions={versions}
      batches={batches}
      error={error}
      shown={shown}
      published={published}
      changes={changes}
      walk={walk}
      onStep={onStep}
      onPick={(version) => setViewerState(id, selectHistoryVersion(version, head))}
    />
  )
}
