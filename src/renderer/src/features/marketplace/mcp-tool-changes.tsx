// A library server's tools that changed since the user accepted them: the tag on its row, the
// line on its Tools tab and the window that says what changed in each and accepts them.

import { ArrowRight01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import {
  Fragment,
  useEffect,
  useId,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import type { MarketServer } from '@shared/marketplace'
import {
  changedCount,
  firstSentence,
  type McpToolChanges,
  type McpToolDiff,
} from '@shared/mcp-insight'
import {
  plain,
  rowNotes,
  toolChangeNotes,
  toolParams,
  type TextNote,
  type ToolNote,
  type ToolParam,
} from '@shared/mcp-tool-notes'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog } from '@renderer/components/ui/dialog'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { SetButton } from '@renderer/features/settings/controls'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from '@renderer/features/settings/settings-dialog'
import { monthDay } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { rowGlide } from '@renderer/lib/row-glide'
import { useHostScope } from '@renderer/stores/host-scope'
import { useMcpToolChanges } from './hooks'
import './mcp-tool-changes.css'

const glideTools = rowGlide('.k-mcp-change__row')

/** After a server's name: how many of its tools changed, and whether they are held back. */
export function McpToolChangesTag({ changes }: { changes: McpToolChanges }) {
  const { t } = useTranslation('marketplace')
  const count = changedCount(changes)
  return (
    <span className="k-mcp-held-tag">
      {t(changes.guard === 'hold' ? 'mcp.heldTag' : 'mcp.changedTag', { count })}
    </span>
  )
}

/** The Tools tab's line about the changes, with the button that opens them. */
export function McpToolChangesBanner({
  changes,
  review,
}: {
  changes: McpToolChanges
  review(): void
}) {
  const { t } = useTranslation('marketplace')
  const count = changedCount(changes)
  const key =
    changes.guard === 'hold'
      ? 'mcp.page.heldBanner'
      : changes.guard === 'note'
        ? 'mcp.page.noteBanner'
        : 'mcp.page.byAgentBanner'
  return (
    <div className="k-mcp-held" role="status">
      <span>{t(key, { count, date: monthDay(changes.since) })}</span>
      <SetButton size="sm" variant="secondary" onClick={review}>
        {t('mcp.page.reviewChanges')}
      </SetButton>
    </div>
  )
}

export function McpToolChangesDialog({
  server,
  changes,
  open,
  onOpenChange,
}: {
  server: Pick<MarketServer, 'id' | 'title'>
  changes: McpToolChanges | null
  open: boolean
  onOpenChange(open: boolean): void
}) {
  return (
    <Dialog protected surface="install" open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent className="k-mcp-changes-dialog sm:max-w-160">
        {open && (
          <ChangesForm server={server} changes={changes} onDone={() => onOpenChange(false)} />
        )}
      </SettingsDialogContent>
    </Dialog>
  )
}

/** The window's tools: those accepted here stay in their place until it closes. */
interface Review {
  tools: McpToolDiff[] | null
  accepted: ReadonlySet<string>
  busy: ReadonlySet<string>
}

type ReviewStep =
  | { type: 'read'; found: McpToolDiff[] }
  | { type: 'accepting' | 'accepted' | 'failed'; names: readonly string[] }

function review(state: Review, step: ReviewStep): Review {
  if (step.type === 'read') {
    const found = new Map(step.found.map((diff) => [diff.name, diff]))
    const kept = (state.tools ?? []).flatMap((diff) => {
      const now = found.get(diff.name)
      if (now) return [now]
      const stays =
        diff.kind === 'removed' || state.accepted.has(diff.name) || state.busy.has(diff.name)
      return stays ? [diff] : []
    })
    const names = new Set(kept.map((diff) => diff.name))
    return {
      ...state,
      tools: [...kept, ...step.found.filter((diff) => !names.has(diff.name))],
      // One that changed once more waits again.
      accepted: new Set([...state.accepted].filter((name) => !found.has(name))),
    }
  }
  const busy = new Set(state.busy)
  for (const name of step.names) {
    if (step.type === 'accepting') busy.add(name)
    else busy.delete(name)
  }
  const accepted =
    step.type === 'accepted' ? new Set([...state.accepted, ...step.names]) : state.accepted
  return { ...state, busy, accepted }
}

const GROUPS = ['changed', 'added', 'removed'] as const

function ChangesForm({
  server,
  changes,
  onDone,
}: {
  server: Pick<MarketServer, 'id' | 'title'>
  changes: McpToolChanges | null
  onDone(): void
}) {
  const { t } = useTranslation('marketplace')
  const { request } = useHostScope()
  const [{ tools, accepted, busy }, step] = useReducer(review, {
    tools: null,
    accepted: new Set<string>(),
    busy: new Set<string>(),
  })
  const [readError, setReadError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [acceptingAll, setAcceptingAll] = useState(false)
  // With the last tool accepted the server has no changes any more, and so no guard to name.
  const [firstGuard] = useState(changes?.guard ?? 'hold')
  const guard = changes?.guard ?? firstGuard
  // The session's popover opens the window with the changes as they were then; the host tells of
  // every later one, and of a tool that changes once more while it waits.
  const told = useMcpToolChanges(server.id)
  const [reads, readAgain] = useReducer((count: number) => count + 1, 0)
  const revision = JSON.stringify([changes, told, reads])
  useEffect(() => {
    let live = true
    request('market.mcpToolDiff', { serverId: server.id })
      .then((found) => {
        if (!live) return
        setReadError(null)
        step({ type: 'read', found })
      })
      .catch((e: unknown) => live && setReadError(errorMessage(e)))
    return () => {
      live = false
    }
  }, [request, server.id, revision])

  const groups = GROUPS.map((kind) => ({
    kind,
    tools: (tools ?? []).filter((diff) => diff.kind === kind),
  })).filter((group) => group.tools.length > 0)
  const listed = (tools ?? []).filter((diff) => diff.kind !== 'removed')
  const left = listed.filter((diff) => !accepted.has(diff.name))
  const accept = async (diffs: McpToolDiff[], leaving?: () => void) => {
    const names = diffs.map((diff) => diff.name)
    // Only what the window shows is accepted; a host from before that gives no digests.
    const shown = diffs.flatMap(({ name, digest }) => (digest ? [{ name, digest }] : []))
    step({ type: 'accepting', names })
    setError(null)
    try {
      await request('market.acceptMcpTools', {
        serverId: server.id,
        names,
        ...(shown.length > 0 ? { shown } : {}),
      })
      leaving?.()
      step({ type: 'accepted', names })
    } catch (e) {
      step({ type: 'failed', names })
      readAgain()
      setError(t('mcp.changes.failed', { error: errorMessage(e) }))
    }
  }
  const acceptAll = async () => {
    setAcceptingAll(true)
    await accept(left)
    setAcceptingAll(false)
  }
  const tally = groups
    .map((group) => t(`mcp.changes.tally.${group.kind}`, { count: group.tools.length }))
    .join(t('mcp.changes.tallySeparator'))
  const shown = !readError && listed.length > 0
  const finished = tools !== null && !readError && left.length === 0

  return (
    <>
      <SettingsDialogHeader
        title={
          shown
            ? t('mcp.changes.titleCount', { name: server.title, count: listed.length })
            : t('mcp.changes.title', { name: server.title })
        }
      >
        {shown
          ? t(`mcp.changes.guard.${guard}`, { tally })
          : !readError && !tools && t('mcp.changes.loading')}
      </SettingsDialogHeader>
      <SettingsDialogBody className="k-mcp-changes">
        {readError ? (
          <p className="k-mcp-warning">{t('mcp.changes.readFailed', { error: readError })}</p>
        ) : !tools ? (
          <div aria-busy="true" className="k-mcp-changes__loading">
            {['w-2/5', 'w-3/5', 'w-1/3', 'w-1/2'].map((width) => (
              <div key={width}>
                <Skeleton className={`h-3 ${width}`} />
                <Skeleton className="h-3 w-4/5" />
              </div>
            ))}
          </div>
        ) : listed.length === 0 ? (
          <p className="k-mcp-muted">{t('mcp.changes.none')}</p>
        ) : (
          <div className="k-mcp-changes__list" ref={glideTools}>
            {groups.map((group) => (
              <section key={group.kind}>
                <h3>
                  {t(`mcp.changes.group.${group.kind}`)} <span>{group.tools.length}</span>
                </h3>
                <ul>
                  {group.tools.map((diff) =>
                    diff.kind === 'removed' ? (
                      <li key={diff.name} className="k-mcp-change__gone">
                        <code className="k-mkt-mono">{diff.name}</code>
                      </li>
                    ) : (
                      <ToolChange
                        key={diff.name}
                        diff={diff}
                        accepted={accepted.has(diff.name)}
                        busy={busy.has(diff.name)}
                        onAccept={(leaving) => void accept([diff], leaving)}
                      />
                    ),
                  )}
                </ul>
              </section>
            ))}
          </div>
        )}
      </SettingsDialogBody>
      {error && (
        <p className="k-mcp-warning k-mcp-changes__error" role="alert">
          {error}
        </p>
      )}
      <SettingsDialogFooter>
        {!finished && (
          <SetButton size="md" variant="ghost" onClick={onDone}>
            {t('mcp.changes.later')}
          </SetButton>
        )}
        <SetButton
          size="md"
          variant="primary"
          loading={acceptingAll}
          disabled={!finished && (!shown || busy.size > 0) && !acceptingAll}
          onClick={finished ? onDone : () => void acceptAll()}
        >
          {finished
            ? t('mcp.changes.done')
            : left.length < listed.length
              ? t('mcp.changes.acceptRest', { count: left.length })
              : t('mcp.changes.acceptAll')}
        </SetButton>
      </SettingsDialogFooter>
    </>
  )
}

function ToolChange({
  diff,
  accepted,
  busy,
  onAccept,
}: {
  diff: McpToolDiff
  accepted: boolean
  busy: boolean
  /** `leaving` runs just before the button gives way to the accepted mark. */
  onAccept(leaving: () => void): void
}) {
  const { t } = useTranslation('marketplace')
  const [open, setOpen] = useState(false)
  const details = useId()
  const row = useRef<HTMLButtonElement>(null)
  const { before, after } = diff
  const changed = useMemo(
    () => (before && after ? toolChangeNotes(before, after) : null),
    [before, after],
  )
  const { said, more } = rowNotes(changed?.notes ?? [])
  return (
    <li className="k-mcp-change" data-accepted={accepted || undefined}>
      <div className="k-mcp-change__row">
        <button
          ref={row}
          type="button"
          className="k-mcp-change__open"
          aria-expanded={open}
          aria-controls={open ? details : undefined}
          onClick={() => setOpen(!open)}
        >
          <span className="k-mcp-change__name">
            <code className="k-mkt-mono">{diff.name}</code>
            <Icon icon={ArrowRight01Icon} size={14} />
          </span>
          {changed ? (
            <>
              {said.map((note, i) => (
                <span key={i} className="k-mcp-change__note">
                  <Note note={note} />
                </span>
              ))}
              {more > 0 && (
                <span className="k-mcp-change__note k-mcp-muted">
                  {t('mcp.changes.more', { count: more })}
                </span>
              )}
            </>
          ) : (
            <span className="k-mcp-change__note">
              <bdi>{firstSentence(after?.description) || t('mcp.changes.noDescription')}</bdi>
            </span>
          )}
        </button>
        <div className="k-mcp-change__end">
          {accepted ? (
            <span className="k-mcp-change__accepted">
              <Icon icon={Tick02Icon} size={14} />
              {t('mcp.changes.accepted')}
            </span>
          ) : (
            <SetButton
              size="sm"
              variant="secondary"
              loading={busy}
              aria-label={t('mcp.changes.acceptOne', { name: diff.name })}
              onClick={(event) => {
                const button = event.currentTarget
                onAccept(() => {
                  // The row keeps the focus its button had, inside the window's shadow root.
                  const root = button.getRootNode() as Document | ShadowRoot
                  if (root.activeElement === button) row.current?.focus({ preventScroll: true })
                })
              }}
            >
              {t('mcp.changes.accept')}
            </SetButton>
          )}
        </div>
      </div>
      {open && after && (
        <div id={details} className="k-mcp-change__details">
          <h4>{t('mcp.changes.description')}</h4>
          <p>
            <bdi>{after.description?.trim() || t('mcp.changes.noDescription')}</bdi>
          </p>
          <h4>{t('mcp.changes.parameters')}</h4>
          <Params inputSchema={after.inputSchema} marks={changed?.marks} />
        </div>
      )}
    </li>
  )
}

/** Whole numbers' own ends, which some servers write out for every number. */
const NO_LIMIT = new Set([
  `maximum: ${Number.MAX_SAFE_INTEGER}`,
  `minimum: ${Number.MIN_SAFE_INTEGER}`,
])

function Params({
  inputSchema,
  marks,
}: {
  inputSchema: unknown
  marks?: ReadonlyMap<string, 'added' | 'changed'>
}) {
  const { t } = useTranslation('marketplace')
  const typeNames = useTypeNames()
  const { params, rest } = useMemo(() => toolParams(inputSchema), [inputSchema])
  const facts = (param: ToolParam) => [
    ...(param.choices
      ? [t('mcp.changes.choices', { list: param.choices.map(plain).join(', ') })]
      : []),
    ...(param.default !== null ? [t('mcp.changes.default', { value: plain(param.default) })] : []),
    ...param.rest.filter((fact) => !NO_LIMIT.has(fact)),
  ]
  return (
    <>
      {params.length === 0 && <p>{t('mcp.changes.noParameters')}</p>}
      {params.length > 0 && (
        <ul>
          {params.map((param) => {
            const mark = marks?.get(param.key)
            return (
              <li key={param.key}>
                <div>
                  <code className="k-mkt-mono">{param.name}</code>
                  <small>
                    {[
                      t(param.required ? 'mcp.changes.required' : 'mcp.changes.optional'),
                      ...(param.types.length > 0 ? [typeNames(param.types)] : []),
                    ].join(' · ')}
                  </small>
                  {mark && (
                    <span className="k-mcp-tag" data-tag={mark}>
                      {t(`mcp.page.change.${mark}`)}
                    </span>
                  )}
                </div>
                {param.description && (
                  <p>
                    <bdi>{param.description}</bdi>
                  </p>
                )}
                {facts(param).map((fact) => (
                  <small key={fact}>
                    <bdi>{fact}</bdi>
                  </small>
                ))}
              </li>
            )
          })}
        </ul>
      )}
      {rest.map((fact) => (
        <small key={fact}>
          <bdi>{fact}</bdi>
        </small>
      ))}
    </>
  )
}

const TYPES = ['string', 'number', 'integer', 'boolean', 'array', 'object', 'null'] as const

/** What JSON Schema's type names are called, several joined by "or". */
function useTypeNames(): (types: readonly string[]) => string {
  const { t, i18n } = useTranslation('marketplace')
  const one = (type: string): string => {
    if (type.startsWith('array:')) {
      return t('mcp.changes.type.listOf', { type: one(type.slice('array:'.length)) })
    }
    const known = TYPES.find((name) => name === type)
    return known ? t(`mcp.changes.type.${known}`) : type
  }
  return (types) =>
    types.length === 0
      ? t('mcp.changes.type.any')
      : new Intl.ListFormat(i18n.language, { type: 'disjunction' }).format(types.map(one))
}

/**
 * A sentence of the copy with `parts` in the places of its values. The server's words never pass
 * through the copy, which would read tags in them as its own.
 */
function fill<Name extends string>(
  sentence: (marks: Record<Name, string>) => string,
  parts: Record<Name, ReactNode>,
) {
  const names = Object.keys(parts) as Name[]
  const marks = Object.fromEntries(names.map((name, i) => [name, `\uE000${i}\uE001`]))
  return sentence(marks as Record<Name, string>)
    .split(/\uE000(\d+)\uE001/)
    .map((piece, i) => (
      <Fragment key={i}>{i % 2 === 1 ? parts[names[Number(piece)]!] : piece}</Fragment>
    ))
}

const code = (text: string) => <code className="k-mkt-mono">{text}</code>
const quoted = (text: string) => <bdi>{text}</bdi>

const MAX_CHOICES = 5

function Note({ note }: { note: ToolNote }) {
  const { t } = useTranslation('marketplace')
  const typeNames = useTypeNames()
  switch (note.kind) {
    case 'param-added':
      return fill(
        (marks) =>
          t(
            note.required ? 'mcp.changes.note.addedRequired' : 'mcp.changes.note.addedOptional',
            marks,
          ),
        { param: code(note.param) },
      )
    case 'type':
      return fill((marks) => t('mcp.changes.note.type', marks), {
        param: code(note.param),
        from: typeNames(note.from),
        to: typeNames(note.to),
      })
    case 'choices-added':
    case 'choices-removed':
    case 'choices-set': {
      const { choices, kind } = note
      const single = choices.length === 1 && kind !== 'choices-set'
      return fill(
        (marks) => t(single ? `mcp.changes.note.${kind}-one` : `mcp.changes.note.${kind}`, marks),
        {
          param: code(note.param),
          choices: (
            <>
              {choices.slice(0, MAX_CHOICES).map((choice, i) => (
                <Fragment key={choice}>
                  {i > 0 && t('mcp.changes.choiceSeparator')}
                  {code(plain(choice))}
                </Fragment>
              ))}
              {choices.length > MAX_CHOICES && '…'}
            </>
          ),
        },
      )
    }
    case 'default-set':
      return fill((marks) => t('mcp.changes.note.default-set', marks), {
        param: code(note.param),
        to: code(plain(note.to)),
      })
    case 'default':
      return fill((marks) => t('mcp.changes.note.default', marks), {
        param: code(note.param),
        from: code(plain(note.from)),
        to: code(plain(note.to)),
      })
    case 'param-text':
      return <TextChange text={note.text} param={note.param} />
    case 'text':
      return <TextChange text={note.text} />
    case 'definition':
      return t('mcp.changes.note.definition')
    default:
      return fill((marks) => t(`mcp.changes.note.${note.kind}`, marks), { param: code(note.param) })
  }
}

/** How the tool's description changed, or that of its parameter `param`. */
function TextChange({ text, param }: { text: TextNote; param?: string }) {
  const { t } = useTranslation('marketplace')
  const of = param === undefined ? 'mcp.changes.text' : 'mcp.changes.paramText'
  const parts = { param: param !== undefined && code(param) }
  switch (text.how) {
    case 'added':
    case 'removed':
      return fill((marks) => t(`${of}.${text.how}`, marks), { ...parts, text: quoted(text.text) })
    case 'replaced':
      return fill((marks) => t(`${of}.replaced`, marks), {
        ...parts,
        from: quoted(text.from),
        to: quoted(text.to),
      })
    case 'places':
      return fill((marks) => t(`${of}.places`, { ...marks, count: text.count }), parts)
    default:
      return fill((marks) => t(`${of}.${text.how}`, marks), parts)
  }
}
