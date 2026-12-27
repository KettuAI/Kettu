import {
  ArrowUpRight01Icon,
  CheckmarkCircle02Icon,
  FigmaIcon,
  GitCommitIcon,
  GithubIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  Notion01Icon,
  PackageAddIcon,
  RecordIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { githubIssueUrl } from '@shared/git'
import { plainCell, type ReplyCard } from '@shared/reply-cards'
import { GlideList } from '@renderer/components/glide-list'
import { useProjectRepository } from '@renderer/features/git/gh-reference-data'
import { ConfirmedLink } from '../link-confirm'
import { InsideLink } from '../markdown/live'
import { useCard } from './card-context'
import { CardText, Icon, More, WaitRows } from './parts'

type Kind = 'pull' | 'issue' | 'commit' | 'release' | 'repo' | 'notion' | 'figma' | 'web'
type LinkState = 'merged' | 'open' | 'draft' | 'closed'

interface Target {
  kind: Kind
  /** Where it is, in a few characters: `storefront #482`, or the site. */
  place: string
  /** Null for a bare "#12" outside a repository Kettu knows. */
  url: string | null
}

const ADDRESS = /(?:https?:\/\/)?(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?(?:\/[^\s)|]*)?/i
const LOCAL = /https?:\/\/(?:localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:\/[^\s)|]*)?/i
const STATES: readonly (readonly [RegExp, LinkState])[] = [
  [/^(?:已合并|合并|已修复|修好|已解决|merged|done|fixed|resolved|completed)/i, 'merged'],
  [/^(?:草稿|draft)/i, 'draft'],
  [/^(?:已关闭|关闭|closed|declined)/i, 'closed'],
  [/^(?:开着|打开|待合并|待审|待定|等.*审|open|in.?review|review|ready)/i, 'open'],
]

const stateOfLink = (cell: string | undefined): LinkState | undefined =>
  STATES.find(([words]) => words.test((cell ?? '').trim()))?.[1]

function targetOf(cell: string, repo: { owner: string; repo: string } | null): Target | null {
  const written = /\]\(([^)]+)\)/.exec(cell)?.[1] ?? cell
  const address = (LOCAL.exec(written) ?? ADDRESS.exec(written))?.[0]
  if (!address) {
    const number = /(?:([\w.-]+)\/)?([\w.-]+)?#(\d+)/.exec(cell)
    if (!number) return null
    const [owner, name] = [number[1] ?? repo?.owner, number[2] ?? repo?.repo]
    return {
      kind: 'pull',
      place: `${number[2] ?? ''} #${number[3]}`.trim(),
      url: owner && name ? githubIssueUrl(owner, name, Number(number[3])) : null,
    }
  }
  const url = URL.parse(/^https?:/i.test(address) ? address : `https://${address}`)
  if (!url) return null
  const host = url.host.replace(/^www\./, '')
  const [, name, type, id] = url.pathname.split('/').filter(Boolean)
  if (host === 'github.com' && type) {
    const kind = (
      { pull: 'pull', issues: 'issue', commit: 'commit', releases: 'release' } as const
    )[type]
    const last = url.pathname.split('/').at(-1)
    const at = kind === 'commit' ? id?.slice(0, 7) : kind === 'release' ? last : id && `#${id}`
    return { kind: kind ?? 'repo', place: kind && at ? `${name} ${at}` : name!, url: url.href }
  }
  const kind = /(?:^|\.)notion\.(?:so|site)$/.test(host)
    ? 'notion'
    : /(?:^|\.)figma\.com$/.test(host)
      ? 'figma'
      : host === 'github.com'
        ? 'repo'
        : 'web'
  return { kind, place: host, url: url.href }
}

const ICONS: Record<Exclude<Kind, 'web'>, IconSvgElement> = {
  pull: GitPullRequestIcon,
  issue: RecordIcon,
  commit: GitCommitIcon,
  release: PackageAddIcon,
  repo: GithubIcon,
  notion: Notion01Icon,
  figma: FigmaIcon,
}
const PULL_ICONS: Partial<Record<LinkState, IconSvgElement>> = {
  merged: GitMergeIcon,
  draft: GitPullRequestDraftIcon,
  closed: GitPullRequestClosedIcon,
}

function Face({ target, state, name }: { target: Target | null; state?: LinkState; name: string }) {
  const kind = target?.kind ?? 'web'
  const icon =
    kind === 'web'
      ? null
      : kind === 'pull' && state && PULL_ICONS[state]
        ? PULL_ICONS[state]
        : kind === 'issue' && state === 'merged'
          ? CheckmarkCircle02Icon
          : ICONS[kind]
  const letter = [...(target?.place || name).trim()][0]?.toUpperCase()
  return (
    <span className="rc-link-face" data-state={state}>
      {icon ? <Icon icon={icon} /> : <b>{letter}</b>}
    </span>
  )
}

const FIRST = 6

/** Pull requests, issues, pages and sources, each with where it is and what it is good for. */
export function Links({ card }: { card: ReplyCard }) {
  const { t } = useTranslation('session')
  const { memory, remember, width, measure } = useCard()
  const repo = useProjectRepository()
  const { rows, done } = card
  const head = card.head ?? []
  const named = head.findIndex(
    (name, i) => i > 0 && /^(?:链接|地址|网址|url|link|href)/i.test(name),
  )
  const urlColumn =
    named > 0
      ? named
      : head.findIndex(
          (_, i) => i > 0 && rows.length > 0 && rows.every((row) => targetOf(row[i] ?? '', repo)),
        )
  const stateColumn = head.findIndex(
    (_, i) => i > 0 && i !== urlColumn && rows.some((row) => stateOfLink(row[i])),
  )
  const asideCap = Math.max(72, Math.min(140, Math.floor(width * 0.28)))
  const folds = done && rows.length > FIRST + 1
  const shown = folds && !memory.all ? rows.slice(0, FIRST) : rows
  return (
    <>
      <GlideList rows=".rc-row" className="rc-links">
        {shown.map((row, i) => {
          const name = (row[0] ?? '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
          const target = targetOf((urlColumn > 0 ? row[urlColumn] : row[0]) ?? '', repo)
          const said = stateColumn > 0 ? (row[stateColumn] ?? '') : ''
          const state = stateOfLink(said)
          const longSaid = said !== '' && measure(plainCell(said), 12.5) > asideCap
          const detail = [
            ...row.filter(
              (cell, c) => c > 0 && c !== urlColumn && c !== stateColumn && cell !== '',
            ),
            ...(longSaid ? [said] : []),
          ].join(' · ')
          const aside = longSaid ? '' : said
          return (
            <div key={i} className="rc-row rc-link">
              <Face target={target} state={state} name={name} />
              <span className="rc-lines">
                <span className="rc-name">
                  {target?.url ? (
                    <ConfirmedLink url={target.url} preserveText preview={false}>
                      <InsideLink value>
                        <CardText>{name}</CardText>
                      </InsideLink>
                    </ConfirmedLink>
                  ) : (
                    <span>
                      <CardText>{name}</CardText>
                    </span>
                  )}
                  {target?.url && <Icon icon={ArrowUpRight01Icon} size={13} />}
                </span>
                {(target?.place || detail) && (
                  <span className="rc-detail">
                    {target && <span className="rc-place">{target.place}</span>}
                    {detail && (
                      <span>
                        <InsideLink value>
                          <CardText>{detail}</CardText>
                        </InsideLink>
                      </span>
                    )}
                  </span>
                )}
              </span>
              {aside && <span className="rc-aside">{aside}</span>}
            </div>
          )
        })}
        {!done && <WaitRows count={Math.max(0, 3 - rows.length)} height={52} />}
      </GlideList>
      {folds && (
        <More
          open={memory.all === true}
          more={t('cards.moreItems', { count: rows.length - FIRST })}
          onToggle={() => remember({ all: !memory.all })}
        />
      )}
    </>
  )
}
