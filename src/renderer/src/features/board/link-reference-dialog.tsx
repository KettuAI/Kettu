import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link01Icon, Tick02Icon, Unlink01Icon } from '@hugeicons/core-free-icons'
import type { SessionSummary } from '@shared/agent-host'
import type { RepositoryReferenceItem } from '@shared/git'
import { isImeComposingKeyEvent } from '@shared/ime-guard'
import {
  isSessionLinkShorthand,
  sessionLinkKey,
  sessionLinkReferenceOf,
} from '@shared/session-links'
import { GlideList } from '@renderer/components/glide-list'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { RepositoryReferenceIcon } from '@renderer/features/git/gh-reference'
import { useGitHubReposOf } from '@renderer/features/git/use-github-repos'
import { disambiguatedRepoLabel } from '@renderer/features/session/composer/github-picker'
import { useGitHubRefPicker } from '@renderer/features/session/composer/use-github-ref-picker'
import { NumberStatus, SkeletonRow } from './link-number-status'
import { useReferenceNumber } from './use-reference-number'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { sessionFolder } from '@renderer/lib/session-folder'
import { cn } from '@renderer/lib/utils'
import { setLinkDialog, setSessionReferenceLink, useBoardStore } from '@renderer/stores/board'
import { loadProjectRepositories, refreshGitProject, useGitStore } from '@renderer/stores/git'
import { findProjectForRepoPath } from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'

const ROW = '[data-link-row]'
// What reads as a link rather than a search: a URL, or github.com without its scheme.
const LINK = /^(?:[a-z][\w+.-]*:\/\/|(?:www\.)?github\.com\/)/i
// How long the dialog waits for the folder's repository before it says there is none.
const PROBE_MS = 6000

interface TypedReference {
  url: string
  key: string
  label: string
  kind: 'issue' | 'pull'
}

function typed(ref: NonNullable<ReturnType<typeof sessionLinkReferenceOf>>): TypedReference {
  return {
    url: ref.url,
    key: sessionLinkKey(ref),
    label: `${ref.owner}/${ref.repo}#${ref.number}`,
    kind: ref.kind,
  }
}

/**
 * Links issues and pull requests to a session: one pasted as a link, or picked from its
 * repositories' recent ones and what a search finds. A linked row shows as selected, and choosing
 * it again unlinks it; the dialog stays open, so several can be linked at once.
 */
export default function LinkReferenceDialog() {
  const sessionId = useBoardStore((s) => s.linkDialog)
  const summary = useSessionsStore((s) => (sessionId ? s.byId[sessionId] : undefined))
  return (
    <Dialog open={summary !== undefined} onOpenChange={(open) => !open && setLinkDialog(null)}>
      <DialogContent
        size="form"
        // The search takes the focus, as the dialog opens to be typed in.
        initialFocus={() => document.querySelector<HTMLElement>('[data-link-dialog-input]')}
      >
        {summary && <LinkReferenceBody key={summary.id} summary={summary} />}
      </DialogContent>
    </Dialog>
  )
}

/** The session's GitHub repositories, read for the dialog when nothing has read them yet. */
function useSessionRepos(summary: SessionSummary) {
  const folder = summary.scratch ? null : sessionFolder(summary)
  const projects = useProjectsStore((s) => s.projects)
  const project = useMemo(
    () =>
      findProjectForRepoPath(projects, summary.projectPath, summary.projectOwner) ??
      findProjectForRepoPath(projects, folder),
    [projects, summary.projectPath, summary.projectOwner, folder],
  )
  const known = useGitStore((s) => !folder || folder in s.status)
  const [waited, setWaited] = useState(false)
  const projectPath = project?.path
  useEffect(() => {
    if (folder && !(folder in useGitStore.getState().status)) refreshGitProject(folder)
    if (projectPath) void loadProjectRepositories(projectPath).catch(() => {})
    const timer = setTimeout(() => setWaited(true), PROBE_MS)
    return () => clearTimeout(timer)
  }, [folder, projectPath])
  return { ...useGitHubReposOf(project, folder), folder, probing: !known && !waited }
}

function LinkReferenceBody({ summary }: { summary: SessionSummary }) {
  const { t } = useTranslation(['board', 'composer'])
  const hostId = hostOfSession(summary)
  const { repos, currentRepo, folder, probing } = useSessionRepos(summary)
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set())
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const query = text.trim()
  const link = LINK.test(query)
  const shorthand = isSessionLinkShorthand(query)
  // A typed owner/repo#12 does not say which it is, so it is offered as both.
  const typedRows = useMemo((): TypedReference[] => {
    if (shorthand) {
      return [sessionLinkReferenceOf(query, 'issue'), sessionLinkReferenceOf(query, 'pull')]
        .filter((ref) => ref !== null)
        .map(typed)
    }
    const ref = link ? sessionLinkReferenceOf(query) : null
    return ref ? [typed(ref)] : []
  }, [query, link, shorthand])
  const links = summary.links
  // A bare number is read as that number in each repository it may be in, a fork's upstream too.
  const lookup = useReferenceNumber(hostId, query, folder, currentRepo, repos, links)
  const numbered = lookup.number !== null
  // A link that names no issue or pull request is not searched for, since GitHub would get it.
  const search = link || shorthand || numbered ? null : query
  const picker = useGitHubRefPicker(hostId, repos, search, currentRepo)
  // What is linked, by key in lower case, with the kind it is linked as.
  const linked = useMemo(() => {
    const map = new Map<string, 'issue' | 'pull'>()
    for (const item of links ?? []) {
      const ref = sessionLinkReferenceOf(item.url)
      if (ref) map.set(sessionLinkKey(ref), ref.kind)
    }
    return map
  }, [links])

  const toggle = (url: string, key: string, kind: 'issue' | 'pull') => {
    if (busy.has(key)) return
    setBusy((keys) => new Set(keys).add(key))
    setError(null)
    // Choosing the other kind of a linked number corrects the link instead of dropping it.
    const on = linked.get(key) !== kind
    setSessionReferenceLink(summary.id, url, on)
      .then(() => {
        if (on && typedRows.some((row) => row.key === key)) setText('')
      })
      .catch((err: unknown) => setError(errorMessage(err)))
      .finally(() =>
        setBusy((keys) => {
          const next = new Set(keys)
          next.delete(key)
          return next
        }),
      )
  }

  const onInputKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingKeyEvent(event)) {
      // Escape ends the composition, not the dialog.
      if (event.key === 'Escape') event.stopPropagation()
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (event.repeat) return
      // A number links at once only when every repository answered and one alone has it.
      if (numbered && !(lookup.done && failed.length === 0 && hits.length === 1)) return
      listRef.current?.querySelector<HTMLButtonElement>(ROW)?.click()
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      listRef.current?.querySelector<HTMLButtonElement>(ROW)?.focus()
    }
  }

  const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const rows = [...(listRef.current?.querySelectorAll<HTMLButtonElement>(ROW) ?? [])]
    const at = rows.indexOf(document.activeElement as HTMLButtonElement)
    const next = at + (event.key === 'ArrowDown' ? 1 : -1)
    if (next < 0) inputRef.current?.focus()
    else rows[Math.min(next, rows.length - 1)]?.focus()
  }

  const hits = lookup.repos.flatMap(({ answer }) =>
    answer.status === 'found' ? [answer.item] : [],
  )
  const failed = lookup.repos.filter(({ answer }) => answer.status === 'failed')
  const rows = search === null ? [] : picker.rows
  // With nothing typed, what is linked from elsewhere shows first, so it can be unlinked here.
  const found = new Set(rows.map(({ item }) => sessionLinkKey(item)))
  const elsewhere =
    query === ''
      ? [...(links ?? [])]
          .reverse()
          .flatMap((item) => {
            const ref = sessionLinkReferenceOf(item.url)
            return ref ? [typed(ref)] : []
          })
          .filter((row) => !found.has(row.key))
      : []
  const listed = [...typedRows, ...elsewhere]
  // With a number, a folder whose remotes are still being read may yet name its upstream.
  const noRepo = numbered
    ? lookup.repos.length === 0 && !probing && !lookup.resolving
    : repos.length === 0 && !probing
  let note: string | null = null
  if (link && typedRows.length === 0) note = t('status.linkDialog.notALink')
  else if (numbered && noRepo) note = t('status.linkDialog.noRepo')
  else if (search !== null && rows.length === 0 && listed.length === 0) {
    if (noRepo) note = t('status.linkDialog.noRepo')
    else if (probing) note = null
    else if (picker.unavailable === 'gh-missing') note = t('composer:githubRefs.ghMissing')
    else if (picker.unavailable === 'gh-signed-out') note = t('composer:githubRefs.ghSignedOut')
    else if (picker.unavailable) note = t('status.linkDialog.searchFailed')
    else if (!picker.loading && !picker.searching) {
      note = t(picker.hasQuery ? 'composer:githubRefs.noMatch' : 'composer:githubRefs.empty')
    }
  }
  const loading =
    search !== null &&
    rows.length === 0 &&
    (probing || (!noRepo && (picker.loading || picker.searching)))

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('status.linkDialog.title')}</DialogTitle>
        <DialogDescription>{t('status.linkDialog.description')}</DialogDescription>
      </DialogHeader>
      <div className="flex min-w-0 flex-col gap-2">
        <Input
          ref={inputRef}
          data-link-dialog-input=""
          value={text}
          onChange={(event) => {
            setText(event.target.value)
            setError(null)
          }}
          onKeyDown={onInputKey}
          placeholder={t(
            noRepo ? 'status.linkDialog.pastePlaceholder' : 'status.linkDialog.placeholder',
          )}
          aria-label={t('status.linkDialog.title')}
          spellCheck={false}
          autoComplete="off"
        />
        <div ref={listRef} onKeyDown={onListKey} className="-mx-1 min-w-0">
          <GlideList
            rows={ROW}
            className="flex max-h-[calc(320px*var(--ui-scale))] min-h-[calc(120px*var(--ui-scale))] flex-col overflow-y-auto p-1"
            glideClassName="rounded-md"
          >
            {listed.map((row) => (
              <LinkRow
                key={`${row.kind}:${row.key}`}
                icon={<Glyph icon={Link01Icon} size={14} className="text-tertiary" />}
                label={row.label}
                title={t(
                  row.kind === 'pull' ? 'status.linkDialog.pull' : 'status.linkDialog.issue',
                )}
                selected={linked.get(row.key) === row.kind}
                busy={busy.has(row.key)}
                onChoose={() => toggle(row.url, row.key, row.kind)}
              />
            ))}
            {numbered &&
              !noRepo &&
              lookup.repos.map(({ repo, answer }) => {
                const name = `${repo.owner}/${repo.repo}`
                if (answer.status === 'loading' || (probing && answer.status !== 'found')) {
                  return <SkeletonRow key={name} />
                }
                if (answer.status !== 'found') return null
                const item = answer.item
                const key = sessionLinkKey(item)
                return (
                  <LinkRow
                    key={key}
                    icon={<RepositoryReferenceIcon item={item} size={14} />}
                    label={`#${item.number}`}
                    title={item.title}
                    kind={t(
                      item.kind === 'pull' ? 'status.linkDialog.pull' : 'status.linkDialog.issue',
                    )}
                    repo={name}
                    selected={linked.get(key) === item.kind}
                    busy={busy.has(key)}
                    onChoose={() => toggle(referenceUrl(item), key, item.kind)}
                  />
                )
              })}
            {numbered && lookup.resolving && <SkeletonRow />}
            {rows.map(({ item }) => {
              const key = sessionLinkKey(item)
              const url = referenceUrl(item)
              const repo = repos.length > 1 ? disambiguatedRepoLabel(item, repos) : null
              return (
                <LinkRow
                  key={key}
                  icon={<RepositoryReferenceIcon item={item} size={14} />}
                  label={`#${item.number}`}
                  title={item.title}
                  repo={repo}
                  selected={linked.get(key) === item.kind}
                  busy={busy.has(key)}
                  onChoose={() => toggle(url, key, item.kind)}
                />
              )
            })}
            {rows.length > 0 && picker.searching && (
              <div className="flex h-8 items-center gap-2 px-2" aria-hidden>
                <Skeleton className="size-3.5 rounded-full" />
                <Skeleton className="h-3 flex-1" />
              </div>
            )}
            {loading && [0, 1, 2].map((index) => <SkeletonRow key={index} />)}
            {note && (
              <p className="flex flex-1 items-center justify-center px-4 py-6 text-center text-small text-tertiary">
                {note}
              </p>
            )}
          </GlideList>
        </div>
        {numbered && !noRepo && <NumberStatus lookup={lookup} hits={hits.length} />}
        {picker.partialFailure && rows.length > 0 && (
          <p className="text-small text-tertiary">{t('composer:githubRefs.partialFailure')}</p>
        )}
        {error && <p className="text-small text-danger">{error}</p>}
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={() => setLinkDialog(null)}>
          {t('status.linkDialog.done')}
        </Button>
      </DialogFooter>
    </>
  )
}

function referenceUrl(item: RepositoryReferenceItem): string {
  return sessionLinkReferenceOf(item.url, item.kind)?.url ?? item.url
}

/**
 * A row's action at its end: a linked one says so and turns into Unlink under the pointer or the
 * keyboard's focus, an unlinked one offers Link the same way. Both labels share one cell, so the
 * swap never moves the row.
 */
function RowAction({ selected }: { selected: boolean }) {
  const { t } = useTranslation('board')
  const swap = 'transition-opacity duration-(--duration-fast) motion-reduce:transition-none'
  const rest = 'group-hover/link:opacity-0 group-focus-visible/link:opacity-0'
  const shown = 'opacity-0 group-hover/link:opacity-100 group-focus-visible/link:opacity-100'
  return (
    <span className="grid shrink-0 text-hint" aria-hidden>
      {selected && (
        <span
          className={cn(
            'col-start-1 row-start-1 flex items-center justify-end gap-1 text-secondary',
            swap,
            rest,
          )}
        >
          <Glyph icon={Tick02Icon} size={12} />
          {t('status.linkDialog.linked')}
        </span>
      )}
      <span
        className={cn(
          'col-start-1 row-start-1 flex items-center justify-end gap-1',
          selected ? 'text-danger' : 'text-secondary',
          swap,
          shown,
        )}
      >
        <Glyph icon={selected ? Unlink01Icon : Link01Icon} size={12} />
        {t(selected ? 'status.linkDialog.unlink' : 'status.linkDialog.link')}
      </span>
    </span>
  )
}

function LinkRow({
  icon,
  label,
  title,
  kind = null,
  repo = null,
  selected,
  busy,
  onChoose,
}: {
  icon: ReactNode
  label: string
  title: string
  /** Issue or pull request, in words, where the icon alone would have to say it. */
  kind?: string | null
  repo?: string | null
  selected: boolean
  busy: boolean
  onChoose: () => void
}) {
  const { t } = useTranslation('board')
  const action = t(selected ? 'status.linkDialog.unlinkHint' : 'status.linkDialog.linkHint')
  return (
    <button
      type="button"
      data-link-row=""
      aria-pressed={selected}
      aria-busy={busy || undefined}
      aria-description={action}
      onClick={onChoose}
      title={`${[repo, label, kind, title].filter(Boolean).join(' ')} \u00b7 ${action}`}
      className={cn(
        'group/link flex min-h-8 w-full min-w-0 shrink-0 items-center gap-2 rounded-md px-2 text-left text-menu outline-none select-none focus-ring',
        selected && 'bg-selected',
        busy && 'opacity-60',
      )}
    >
      <span className="flex size-3.5 shrink-0 items-center justify-center">{icon}</span>
      <span className="shrink-0 font-mono text-hint font-medium text-secondary tabular-nums">
        {label}
      </span>
      <span className="min-w-0 flex-1 truncate text-primary">{title}</span>
      {kind && <span className="shrink-0 text-hint text-tertiary">{kind}</span>}
      {repo && <span className="max-w-32 shrink-0 truncate text-hint text-tertiary">{repo}</span>}
      <RowAction selected={selected} />
    </button>
  )
}
