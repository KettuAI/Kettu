import { useMemo, useRef, type ReactNode, type Ref } from 'react'
import {
  Cancel01Icon,
  File01Icon,
  FileEditIcon,
  SecurityCheckIcon,
  Shield01Icon,
  Tick02Icon,
  TickDouble02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { isMcpToolDisplay } from '@shared/mcp-call'
import {
  KETTU_ALLOW_BOT_MCP_OPTION_ID,
  KETTU_ALLOW_SESSION_OPTION_ID,
} from '@shared/permission-modes'
import {
  previewsCommand,
  type AgentId,
  type PermissionKind,
  type PermissionOption,
  type ToolAutoReview,
  type ToolContent,
  type ToolEntry,
} from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  PermissionRequest,
  type PermissionDecision,
  type PermissionLabels,
  type PermissionPreviewItem,
  type PermissionScope,
} from '@renderer/components/affect/permission-request'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { Spinner } from '@renderer/components/ui/spinner'
import { basename, relativePath } from '@renderer/lib/format'
import { hostOfPath } from '@renderer/lib/host-paths'
import { containsActiveElement } from '@renderer/lib/protected-surface'
import { cn } from '@renderer/lib/utils'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import { codeSpans, labelText, respondToPermission, toolLabel } from './helpers'
import { isCommandEcho } from './shell'
import { StepCard } from './tool-call'
import { KIND_GLYPH, stepFacts, useToolCallLabels } from './tool-call-model'
import { ContentBlock, ToolMedia } from './tool-parts'
import { UntrustedFolderNote } from './untrusted-folder-note'
import { useAnswering } from './use-answering'
import { cachedStats, useDiffStats } from './use-diff-stats'
import { useUntrustedFolder } from './use-untrusted-folder'

const ACTION_KEY = {
  read: 'read',
  edit: 'edit',
  delete: 'delete',
  move: 'move',
  search: 'search',
  execute: 'execute',
  think: 'other',
  fetch: 'fetch',
  switch_mode: 'switchMode',
  other: 'other',
} as const satisfies Record<ToolEntry['toolKind'], string>

const ANSWER_KEY = {
  allow_once: 'allowOnce',
  allow_always: 'allowAlways',
  reject_once: 'rejectOnce',
  reject_always: 'rejectAlways',
} as const satisfies Record<PermissionKind, string>

type AutoReviewModeKey = 'default' | 'acceptEdits' | 'auto' | 'plan'
type AutoReviewTriggerKey =
  | 'effective_grant'
  | 'default_grant'
  | 'cross_project_isolation'
  | 'secure_mode'
  | 'default_fallback'
  | 'force_ask_hook'

const AUTO_REVIEW_HARD_TRIGGERS = new Set<string>([
  'force_ask_hook',
  'secure_mode',
  'cross_project_isolation',
  'effective_grant',
])

const AUTO_REVIEW_TRIGGER_KEY: Readonly<Record<string, AutoReviewTriggerKey>> = {
  effective_grant: 'effective_grant',
  default_grant: 'default_grant',
  cross_project_isolation: 'cross_project_isolation',
  secure_mode: 'secure_mode',
  default_fallback: 'default_fallback',
  force_ask_hook: 'force_ask_hook',
}

const AUTO_REVIEW_MODE_KEY: Readonly<Record<string, AutoReviewModeKey>> = {
  default: 'default',
  'accept-edits': 'acceptEdits',
  acceptEdits: 'acceptEdits',
  auto: 'auto',
  plan: 'plan',
}

function AutoReviewMeta({ review }: { review: ToolAutoReview }) {
  const { t } = useTranslation('session')
  const triggerType = review.trigger?.type
  const tone =
    review.decision === 'approved'
      ? 'approved'
      : triggerType && AUTO_REVIEW_HARD_TRIGGERS.has(triggerType)
        ? 'escalated-hard'
        : 'escalated'
  const modeKey =
    review.mode && Object.hasOwn(AUTO_REVIEW_MODE_KEY, review.mode)
      ? AUTO_REVIEW_MODE_KEY[review.mode]
      : undefined
  const modeLabel = modeKey ? t(`permission.autoReview.mode.${modeKey}`) : review.mode
  const triggerKey =
    triggerType && Object.hasOwn(AUTO_REVIEW_TRIGGER_KEY, triggerType)
      ? AUTO_REVIEW_TRIGGER_KEY[triggerType]
      : undefined
  const triggerLabel = triggerType
    ? triggerKey
      ? t(`permission.autoReview.trigger.${triggerKey}`)
      : t('permission.autoReview.trigger.unknown', { type: triggerType })
    : undefined
  return (
    <div className="ks-permission__review" data-tone={tone}>
      <div className="ks-permission__review-row">
        <span className="ks-permission__review-badge">
          <Icon
            icon={review.decision === 'approved' ? SecurityCheckIcon : Shield01Icon}
            size={12}
          />
          {t(`permission.autoReview.${review.decision}`)}
        </span>
        {modeLabel && <span className="ks-permission__review-mode">{modeLabel}</span>}
        {triggerLabel && <span className="ks-permission__review-trigger">{triggerLabel}</span>}
      </div>
      {review.trigger?.detail && (
        <div className="ks-permission__review-detail" title={review.trigger.detail}>
          {review.trigger.detail}
        </div>
      )}
    </div>
  )
}

/**
 * The agent's options on the card: its first denial as Deny, its allows as buttons after it, in
 * its order with the one-time allow first, and any other option as a button of its own before Deny.
 */
interface Answers {
  scopes: PermissionScope[]
  allows: Partial<Record<PermissionScope, PermissionOption>>
  deny: PermissionOption | null
  others: PermissionOption[]
}

function answersOf(options: readonly PermissionOption[]): Answers {
  const allows: Partial<Record<PermissionScope, PermissionOption>> = {}
  const scopes: PermissionScope[] = []
  const deny =
    options.find((o) => o.kind === 'reject_once') ??
    options.find((o) => o.kind === 'reject_always') ??
    null
  const others: PermissionOption[] = []
  for (const option of options) {
    if (option === deny) continue
    const order: PermissionScope[] | null =
      option.kind === 'allow_once'
        ? ['once', 'timed', 'always']
        : option.kind === 'allow_always'
          ? ['always', 'timed', 'once']
          : null
    const scope = order?.find((s) => !allows[s])
    if (!scope) {
      others.push(option)
      continue
    }
    allows[scope] = option
    scopes.push(scope)
  }
  return { scopes, allows, deny, others }
}

/** An option's name as plain words, for a button that sets no code. */
const plainName = (name: string): string =>
  codeSpans(name)
    .map((part) => part.text)
    .join('')

const isAllow = (option: PermissionOption): boolean =>
  option.kind === 'allow_once' || option.kind === 'allow_always'

/** How an answered request reads on the folded card. */
function decisionOf(result: NonNullable<ToolEntry['permissionResult']>): PermissionDecision {
  if (typeof result !== 'object') return { allow: false, scope: 'once', at: 0 }
  return {
    allow: result.kind === 'allow_once' || result.kind === 'allow_always',
    scope: result.kind === 'allow_always' ? 'always' : 'once',
    at: 0,
  }
}

/** What a request would touch: each file it edits with its counts, or reads. */
function previewOf(
  entry: ToolEntry,
  projectPath: string,
  stats: (diff: ToolContent) => { insertions: number; deletions: number } | null,
): PermissionPreviewItem[] {
  const items: PermissionPreviewItem[] = []
  const seen = new Set<string>()
  entry.content.forEach((content, i) => {
    if (content.type !== 'diff') return
    seen.add(content.path)
    const counts = stats(content)
    items.push({
      id: `diff:${i}`,
      label: relativePath(content.path, projectPath),
      icon: <Icon icon={FileEditIcon} size={14} />,
      meta: counts && (
        <span className="tabular">
          <span className="ks-add">+{counts.insertions}</span>{' '}
          <span className="ks-del">−{counts.deletions}</span>
        </span>
      ),
    })
  })
  if (entry.toolKind !== 'execute') {
    entry.locations.forEach((location, i) => {
      if (seen.has(location.path)) return
      seen.add(location.path)
      items.push({
        id: `path:${i}`,
        label: relativePath(location.path, projectPath),
        icon: <Icon icon={entry.toolKind === 'edit' ? FileEditIcon : File01Icon} size={14} />,
      })
    })
  }
  return items
}

/**
 * A tool call that asks for permission, on affectUI's Permission Request: who asks for what, why,
 * and what it touches, then the agent's own answers. Once answered the card folds to one line of
 * what was chosen, which an allowed call's own card follows.
 */
export function PermissionEntry({
  ref,
  sessionId,
  entry,
  projectPath,
  agentName,
  media,
  className,
  agentIdOverride,
  hostIdOverride,
  hideStepCard = false,
  respondSessionId,
}: {
  ref: Ref<HTMLDivElement>
  sessionId: string
  entry: ToolEntry
  projectPath: string
  agentName: string
  media: string[]
  className?: string
  agentIdOverride?: AgentId | null
  hostIdOverride?: string | null
  hideStepCard?: boolean
  respondSessionId?: string
}) {
  const { t } = useTranslation(['session', 'routines'])
  const sessionAgentId = useSessionsStore((s) => s.byId[sessionId]?.agentId ?? null)
  const sessionHostId = useSessionsStore((s) => hostOfPath(s.byId[sessionId]?.projectPath ?? ''))
  const agentId = agentIdOverride !== undefined ? agentIdOverride : sessionAgentId
  const hostId = hostIdOverride !== undefined ? hostIdOverride : sessionHostId
  const routine = useSessionsStore((s) => s.byId[sessionId]?.routine ?? null)
  const level = useRoutinesStore((s) =>
    routine ? (s.byId[routine.routineId]?.scope.level ?? null) : null,
  )
  const targetSessionId = respondSessionId ?? sessionId
  const { answering, error, away, send } = useAnswering(sessionId, targetSessionId)
  const untrusted = useUntrustedFolder(targetSessionId, agentId)
  const toolLabels = useToolCallLabels()
  const root = useRef<HTMLDivElement>(null)
  useDiffStats(entry.content)
  const permission = entry.permission
  const result = entry.permissionResult
  // A request stored before the host marked it keeps the old rule: every command and deletion.
  const risky = permission?.risky ?? (entry.toolKind === 'execute' || entry.toolKind === 'delete')
  const risk = permission?.risk ?? (risky ? 'risky' : 'safe')
  const answers = useMemo(() => answersOf(permission?.options ?? []), [permission])
  const label = toolLabel(entry, projectPath)
  const command = label.kind === 'command' ? label.target : null
  const displayKind =
    entry.toolKind === 'execute' && isMcpToolDisplay(entry) ? 'other' : entry.toolKind
  const action = t(`permission.card.action.${ACTION_KEY[displayKind]}`)
  const target = command
    ? command.split('\n')[0]!
    : label.kind === 'tool'
      ? labelText(label)
      : label.target
  const preview = previewOf(entry, projectPath, (diff) => cachedStats([diff]))
  const decision = permission ? null : result ? decisionOf(result) : null
  const busy = away || answering !== null

  const respond = async (option: PermissionOption | null | undefined) => {
    if (!option || !permission || busy) return
    // An answer from the card's own buttons would leave the focus on nothing once the card folds;
    // after a denial the user says what to do instead in the composer.
    const focused = containsActiveElement(root.current)
    const sent = await send(option.id, () =>
      respondToPermission(targetSessionId, permission.requestId, option.id),
    )
    if (sent && (focused || !isAllow(option))) emitAppEvent({ kind: 'focus-composer' })
  }

  // Enter takes the allow that lasts shortest; the others follow it as buttons of their own.
  // Destructive requests never offer "Always allow".
  const first =
    answers.scopes.find((s) => answers.allows[s]?.kind === 'allow_once') ?? answers.scopes[0]
  const rest = answers.scopes.filter(
    (s) => s !== first && (risk !== 'destructive' || answers.allows[s]?.kind !== 'allow_always'),
  )
  const others =
    risk === 'destructive'
      ? answers.others.filter((option) => option.kind !== 'allow_always')
      : answers.others

  const allowWords = (s: PermissionScope): string => {
    const option = answers.allows[s]
    if (!option) return ''
    if (option.id === KETTU_ALLOW_SESSION_OPTION_ID) return t('permission.card.allowSession')
    if (option.id === KETTU_ALLOW_BOT_MCP_OPTION_ID) return t('permission.card.allowBotMcp')
    const alike = answers.scopes.filter((x) => answers.allows[x]?.kind === option.kind).length
    if (alike === 1 && option.kind === 'allow_once') return t('permission.card.allowOnce')
    if (alike === 1 && option.kind === 'allow_always') return t('permission.card.allowAlways')
    return plainName(option.name)
  }
  // An agent may spell out everything an always answer allows, which the button shows on hover so
  // it keeps one line.
  const allowNote = (s: PermissionScope): string | undefined => {
    const option = answers.allows[s]
    if (!option) return undefined
    if (
      option.id === KETTU_ALLOW_SESSION_OPTION_ID ||
      option.id === KETTU_ALLOW_BOT_MCP_OPTION_ID
    ) {
      return option.description
    }
    const name = plainName(option.name)
    return name === allowWords(s) ? option.description : name
  }

  const labels: Partial<PermissionLabels> = {
    title: (name, what) => (
      <Trans
        t={t}
        i18nKey="permission.card.title"
        values={{ agent: name, action: what }}
        components={{ b: <b dir="auto" /> }}
      />
    ),
    risk: (risk) => t(`permission.card.${risk}`),
    allow: (s) => (
      <>
        {answering !== null && answering === answers.allows[s]?.id ? (
          <Spinner aria-hidden role={undefined} aria-label={undefined} className="size-3.5" />
        ) : (
          <Icon icon={Tick02Icon} size={14} />
        )}
        {allowWords(s)}
      </>
    ),
    deny: answers.deny ? (
      <>
        {answering === answers.deny.id ? (
          <Spinner aria-hidden role={undefined} aria-label={undefined} className="size-3.5" />
        ) : (
          <Icon icon={Cancel01Icon} size={14} />
        )}
        {t('permission.card.deny')}
      </>
    ) : (
      ''
    ),
    more: (count) => t('permission.card.more', { count }),
    showLess: t('permission.card.showLess'),
    result: () => answeredWords(),
  }

  // The folded card's line: what was answered, and what follows from it.
  const answeredWords = (): { headline: string; note: string } => {
    if (result === 'cancelled') {
      return {
        headline: t('permission.answer.cancelled'),
        note: t('permission.card.note.cancelled'),
      }
    }
    if (result === 'withdrawn' || !result) {
      return {
        headline: t('permission.answer.withdrawn'),
        note: t('permission.card.note.withdrawn', { agent: agentName }),
      }
    }
    const isSessionAllow = result.optionId === KETTU_ALLOW_SESSION_OPTION_ID
    const isBotMcpAllow = result.optionId === KETTU_ALLOW_BOT_MCP_OPTION_ID
    const key = isSessionAllow
      ? 'allowSession'
      : isBotMcpAllow
        ? 'allowBotMcp'
        : ANSWER_KEY[result.kind]
    const note = t(`permission.card.note.${key}`, { agent: agentName })
    const { relayed } = result
    if (relayed) {
      const allow = result.kind === 'allow_once'
      const way = relayed.from
        ? allow
          ? 'relayedAllowFrom'
          : 'relayedDenyFrom'
        : allow
          ? 'relayedAllow'
          : 'relayedDeny'
      return {
        headline: t(`permission.answer.${key}`),
        note: t(`permission.answer.${way}`, { plugin: relayed.plugin, from: relayed.from }),
      }
    }
    return {
      headline: t(`permission.answer.${key}`),
      note: result.device
        ? t('permission.answer.onDevice', { answer: note, device: result.device.name })
        : note,
    }
  }

  const allowed = typeof result === 'object' && result !== null && decision?.allow === true
  const facts = allowed ? stepFacts(sessionId, entry) : null
  const more: ReactNode[] = []
  if (permission) {
    if (command && previewsCommand(command)) {
      more.push(
        <div
          key="command"
          data-selectable=""
          data-search-body=""
          className="ks-permission__command"
        >
          <pre>
            <span aria-hidden className="select-none">
              ${' '}
            </span>
            {command}
          </pre>
          <span className="ks-permission__cwd">{basename(projectPath)}</span>
        </div>,
      )
    }
    entry.content.forEach((content, i) => {
      if (command && isCommandEcho(content, command)) return
      more.push(
        <ContentBlock
          key={`content:${i}`}
          sessionId={sessionId}
          entryId={entry.id}
          index={i}
          content={content}
          projectPath={projectPath}
        />,
      )
    })
    if (media.length > 0) {
      more.push(<ToolMedia key="media" sessionId={sessionId} entryId={entry.id} media={media} />)
    }
    if (untrusted && !permission.options.some((option) => option.kind === 'allow_always')) {
      more.push(
        <UntrustedFolderNote
          key="untrusted"
          sessionId={targetSessionId}
          asked={untrusted.asked}
          agentName={agentName}
        />,
      )
    }
    if (level) {
      more.push(
        <p key="scope" className="ks-permission__note">
          {t('permission.outsideScope', { level: t(`routines:permission.level.${level}.name`) })}
        </p>,
      )
    }
  }

  const reasonText = permission?.reason ?? entry.description
  const autoReview = permission?.autoReview
  const reasonNode: ReactNode = autoReview ? (
    <div className="ks-permission__why-stack">
      {reasonText && <div className="ks-permission__reason-text">{reasonText}</div>}
      <AutoReviewMeta review={autoReview} />
    </div>
  ) : (
    reasonText
  )

  return (
    <div
      ref={ref}
      data-entry-id={entry.id}
      className={cn('flex min-w-0 flex-col gap-3.5', className)}
    >
      <div ref={root} className="min-w-0">
        <ProtectedSurface surface="permission" scope="thread" elevated={Boolean(permission)}>
          <PermissionRequest
            className="ks-permission"
            agent={{
              name: agentName,
              avatar: agentId ? <AgentMark agent={agentId} size={14} hostId={hostId} /> : undefined,
            }}
            action={action}
            target={target ?? undefined}
            toolIcon={<Icon icon={KIND_GLYPH[displayKind]} size={12} />}
            risk={risk}
            reason={reasonNode}
            previewTitle={t('permission.card.touches')}
            preview={preview}
            scopes={[first ?? 'once']}
            decision={decision}
            onDecisionChange={(next) => {
              if (!next) return
              void respond(next.allow ? answers.allows[next.scope] : answers.deny)
            }}
            revocable={false}
            disabled={busy}
            actions={others.map((option) => (
              <button
                key={option.id}
                type="button"
                className="ui-prc__btn ks-permission__other"
                disabled={busy}
                title={option.description}
                onClick={() => void respond(option)}
              >
                {answering === option.id && (
                  <Spinner
                    aria-hidden
                    role={undefined}
                    aria-label={undefined}
                    className="size-3.5"
                  />
                )}
                {option.id === KETTU_ALLOW_BOT_MCP_OPTION_ID
                  ? t('permission.card.allowBotMcp')
                  : option.id === KETTU_ALLOW_SESSION_OPTION_ID
                    ? t('permission.card.allowSession')
                    : plainName(option.name)}
              </button>
            ))}
            trailingActions={rest.map((s) => (
              <button
                key={s}
                type="button"
                className="ui-prc__btn ks-permission__always"
                disabled={busy}
                title={allowNote(s)}
                onClick={() => void respond(answers.allows[s])}
              >
                {answering !== null && answering === answers.allows[s]?.id ? (
                  <Spinner
                    aria-hidden
                    role={undefined}
                    aria-label={undefined}
                    className="size-3.5"
                  />
                ) : (
                  <Icon icon={TickDouble02Icon} size={14} />
                )}
                {allowWords(s)}
              </button>
            ))}
            labels={labels}
          >
            {more.length > 0 ? more : undefined}
          </PermissionRequest>
          {error && permission && (
            <p role="alert" className="ks-card-error">
              {error}
            </p>
          )}
        </ProtectedSurface>
      </div>
      {!hideStepCard && facts && (
        <StepCard
          {...facts}
          icon={<Icon icon={facts.glyph} size={14} />}
          sessionId={sessionId}
          entry={entry}
          projectPath={projectPath}
          labels={toolLabels}
        />
      )}
    </div>
  )
}
