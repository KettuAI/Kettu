// Middle-column reading & response views for non-blocking `agentInbox` items, inline Sent
// confirmation animation, Done item summary with Reopen, and enlarged visual pick comparison.

import type { CSSProperties, ReactNode, RefObject } from 'react'
import {
  Archive01Icon,
  ArrowExpand01Icon,
  ArrowShrink01Icon,
  ArrowTurnBackwardIcon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  File01Icon,
  Link01Icon,
  RotateLeft01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  defaultAgentInboxAnswerLabel,
  type AgentInboxAnswer,
  type AgentInboxArtifact,
  type AgentInboxFact,
  type AgentInboxItem,
  type AgentInboxOption,
  type AgentInboxOptionPreview,
} from '@shared/agent-inbox'
import type { DecisionOption } from '@shared/decision'
import { homeMessageViewModeOf, resolveHomeMessagePrimary } from '@shared/home-inbox'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { ProjectPathContext } from '@renderer/features/files/file-refs'
import { DecisionPreviewMedia } from '@renderer/features/session/decision/decision-preview'
import { Markdown } from '@renderer/features/session/markdown'
import { SessionIdContext } from '@renderer/features/session/media/grants'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { longAgo } from '@renderer/lib/format'
import { formatShortcut } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import type { MessageDraft } from './home-helpers'
import type { DoneBlockingItem } from './use-overview'

/** Converts an `AgentInboxOption` with preview into the shape `DecisionPreviewMedia` expects. */
function toDecisionPreviewOption(
  option: AgentInboxOption,
  preview: AgentInboxOptionPreview,
): DecisionOption {
  return {
    id: option.id,
    label: option.title,
    summary: option.summary ?? '',
    then: '',
    ...(option.recommended ? { recommended: true as const } : {}),
    preview,
  }
}

function linkHostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function HomeContextMarkdown({
  markdown,
  done,
  projectPath,
  sessionId,
}: {
  markdown: string
  done?: boolean
  projectPath?: string | null
  sessionId?: string | null
}) {
  const body = <Markdown markdown={markdown} className="markdown-compact" />
  const withSession = sessionId ? (
    <SessionIdContext value={sessionId}>{body}</SessionIdContext>
  ) : (
    body
  )
  const content = projectPath ? (
    <ProjectPathContext value={projectPath}>{withSession}</ProjectPathContext>
  ) : (
    withSession
  )
  return (
    <div className={done ? 'k-home-context k-home-context--done' : 'k-home-context'} dir="auto">
      {content}
    </div>
  )
}

export function HomeFacts({ facts }: { facts: readonly AgentInboxFact[] }) {
  if (facts.length === 0) return null
  return (
    <dl className="k-home-facts">
      {facts.map((fact, idx) => (
        <div key={`${fact.label}:${idx}`} className="k-home-fact">
          <dt>{fact.label}</dt>
          <dd dir="auto" title={fact.value} data-mono={fact.mono || undefined}>
            {fact.value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

export function HomeArtifactChips({
  artifacts,
  onOpen,
}: {
  artifacts: readonly AgentInboxArtifact[]
  onOpen: (artifact: AgentInboxArtifact) => void
}) {
  if (artifacts.length === 0) return null
  return (
    <div className="k-home-artifacts">
      {artifacts.map((art) => (
        <button
          key={art.id}
          type="button"
          className="k-home-artifact-chip"
          title={art.title}
          onClick={() => onOpen(art)}
        >
          <Icon icon={File01Icon} size={13} />
          <span dir="auto">{art.title}</span>
        </button>
      ))}
    </div>
  )
}

function MessageOptions({
  options,
  value,
  recommendedLabel,
  onPick,
}: {
  options: readonly AgentInboxOption[]
  value?: string
  recommendedLabel: string
  onPick: (id: string) => void
}) {
  return (
    <div className="k-home-options" role="radiogroup">
      {options.map((option, i) => {
        const checked = value === option.id
        const lines: Array<readonly ['+' | '–', string]> = [
          ...(option.pros ?? []).slice(0, 3).map((text) => ['+', text] as const),
          ...(option.cons ?? []).slice(0, 3).map((text) => ['–', text] as const),
        ]
        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            className="k-home-opt"
            data-option={option.id}
            aria-checked={checked}
            aria-keyshortcuts={i < 4 ? String(i + 1) : undefined}
            onClick={() => onPick(option.id)}
          >
            <span className="k-home-opt__num k-home-num" aria-hidden="true">
              {i + 1}
            </span>
            <span className="k-home-opt__body">
              <span className="k-home-opt__head">
                <span className="k-home-opt__title" dir="auto">
                  {option.title}
                </span>
                {option.recommended && (
                  <span className="k-home-badge" data-tone="rec">
                    {recommendedLabel}
                  </span>
                )}
              </span>
              {option.summary && (
                <span className="k-home-opt__sum" dir="auto">
                  {option.summary}
                </span>
              )}
              {lines.length > 0 && (
                <span
                  className="k-home-opt__more"
                  data-open={checked || undefined}
                  aria-hidden={!checked}
                >
                  <span className="k-home-opt__more-in">
                    {lines.map(([sign, text], idx) => (
                      <span
                        key={`${sign}:${idx}`}
                        className="k-home-opt__line"
                        data-sign={sign === '+' ? 'pro' : 'con'}
                      >
                        <b aria-hidden="true">{sign}</b>
                        <span dir="auto">{text}</span>
                      </span>
                    ))}
                  </span>
                </span>
              )}
            </span>
          </button>
        )
      })}
    </div>
  )
}

function MessageVisualVariants({
  sessionId,
  options,
  value,
  recommendedLabel,
  onPick,
  onEnlarge,
}: {
  sessionId: string
  options: readonly AgentInboxOption[]
  value?: string
  recommendedLabel: string
  onPick: (id: string) => void
  onEnlarge?: () => void
}) {
  const { t } = useTranslation('overview')
  const cols = Math.min(3, Math.max(2, options.length))
  return (
    <div className="k-home-variants-wrap">
      {onEnlarge && (
        <div className="k-home-variants__bar">
          <button
            type="button"
            className="k-home-btn k-home-btn--quiet k-home-btn--xs"
            onClick={onEnlarge}
          >
            <Icon icon={ArrowExpand01Icon} size={13} />
            <span>{t('home.enlargeCompare')}</span>
            <kbd className="k-home-kbd">F</kbd>
          </button>
        </div>
      )}
      <div
        className="k-home-variants"
        role="radiogroup"
        style={{ '--home-variant-cols': cols } as CSSProperties}
      >
        {options.map((option, i) => {
          const checked = value === option.id
          return (
            <button
              key={option.id}
              type="button"
              role="radio"
              className="k-home-variant"
              data-option={option.id}
              aria-checked={checked}
              aria-keyshortcuts={i < 4 ? String(i + 1) : undefined}
              onClick={() => onPick(option.id)}
            >
              <span className="k-home-variant__thumb">
                {option.preview ? (
                  <DecisionPreviewMedia
                    sessionId={sessionId}
                    option={toDecisionPreviewOption(option, option.preview)}
                  />
                ) : (
                  <span className="k-home-variant__placeholder" dir="auto">
                    {option.summary || option.title}
                  </span>
                )}
              </span>
              <span className="k-home-variant__label">
                <span className="k-home-variant__num k-home-num" aria-hidden="true">
                  {i + 1}
                </span>
                <span className="k-home-variant__title" dir="auto" title={option.title}>
                  {option.title}
                </span>
                {option.recommended && (
                  <span className="k-home-badge" data-tone="rec">
                    {recommendedLabel}
                  </span>
                )}
              </span>
              {option.summary && (
                <span className="k-home-variant__sum" dir="auto" title={option.summary}>
                  {option.summary}
                </span>
              )}
            </button>
          )
        })}
      </div>
    </div>
  )
}

export interface HomeAgentMessageBodyProps {
  item: AgentInboxItem
  draft: MessageDraft
  busy: boolean
  replyRef: RefObject<HTMLInputElement | HTMLTextAreaElement | null>
  onDraftChange: (patch: Partial<MessageDraft>) => void
  onSend: () => void
  onDecline: () => void
  onArchive: () => void
  onLater: () => void
  onOpenArtifact: (artifact: AgentInboxArtifact) => void
  onEnlarge?: () => void
}

/** Interactive body and unified response footer for a non-blocking `agentInbox` item. */
export function HomeAgentMessageBody({
  item,
  draft,
  busy,
  replyRef,
  onDraftChange,
  onSend,
  onDecline,
  onArchive,
  onLater,
  onOpenArtifact,
  onEnlarge,
}: HomeAgentMessageBodyProps) {
  const { t } = useTranslation('overview')
  const hasVisualPreviews = Boolean(item.options?.some((o) => Boolean(o.preview)))
  const mode = homeMessageViewModeOf(item)
  const isQuestion = mode === 'question'
  const isPick = mode === 'pick' && Boolean(item.options?.length)
  const isDecision = mode === 'decision' && Boolean(item.options?.length)
  const isApproval = mode === 'approval'
  const isReport = mode === 'report'

  const primary = resolveHomeMessagePrimary(item, draft)
  const primaryLabel =
    primary.action === 'archive'
      ? t('home.actions.archive')
      : primary.action === 'approve'
        ? t('home.actions.approve')
        : primary.action === 'keep_default'
          ? t('home.actions.keepDefault')
          : t('home.actions.send')

  return (
    <>
      {item.context && (
        <HomeContextMarkdown
          markdown={item.context}
          projectPath={item.projectPath}
          sessionId={item.sessionId}
        />
      )}

      {item.kind === 'default_chosen' && (
        <p className="k-home-nonblocking-hint">{t('home.defaultChosenHint')}</p>
      )}

      <div className="k-home-answer">
        {item.link && (
          <a className="k-home-link-card" {...sessionLinkProps(item.link.url, item.sessionId)}>
            <span className="k-home-link-card__icon" aria-hidden="true">
              <Icon icon={Link01Icon} size={15} />
            </span>
            <span className="k-home-link-card__body">
              <span className="k-home-link-card__label" dir="auto">
                {item.link.label}
              </span>
              <span className="k-home-link-card__sub" dir="auto">
                {item.link.subtitle || linkHostOf(item.link.url)}
              </span>
            </span>
            <span className="k-home-link-card__arrow" aria-hidden="true">
              <Icon icon={ArrowUpRight01Icon} size={14} />
            </span>
          </a>
        )}

        {isPick && item.options && hasVisualPreviews && (
          <MessageVisualVariants
            sessionId={item.sessionId}
            options={item.options}
            value={draft.option}
            recommendedLabel={t('home.recommended')}
            onPick={(id) => onDraftChange({ option: id })}
            onEnlarge={onEnlarge}
          />
        )}

        {isPick && item.options && !hasVisualPreviews && (
          <MessageOptions
            options={item.options}
            value={draft.option}
            recommendedLabel={t('home.recommended')}
            onPick={(id) => onDraftChange({ option: id })}
          />
        )}

        {isDecision && item.options && (
          <MessageOptions
            options={item.options}
            value={draft.option}
            recommendedLabel={t('home.recommended')}
            onPick={(id) => onDraftChange({ option: id })}
          />
        )}

        {item.facts && item.facts.length > 0 && <HomeFacts facts={item.facts} />}

        {item.artifacts && item.artifacts.length > 0 && (
          <HomeArtifactChips artifacts={item.artifacts} onOpen={onOpenArtifact} />
        )}

        {isQuestion && (
          <div className="k-home-free">
            <textarea
              ref={replyRef as RefObject<HTMLTextAreaElement | null>}
              className="k-home-reply k-home-reply--area"
              rows={3}
              value={draft.text}
              placeholder={t('home.placeholder.answer')}
              aria-label={t('home.placeholder.answer')}
              aria-keyshortcuts="R"
              dir="auto"
              disabled={busy}
              onChange={(e) => onDraftChange({ text: e.target.value })}
            />
            {item.suggestions && item.suggestions.length > 0 && (
              <div className="k-home-chips" role="group" aria-label={t('home.suggestions')}>
                {item.suggestions.slice(0, 6).map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    className="k-home-chip"
                    aria-pressed={draft.text === suggestion}
                    disabled={busy}
                    onClick={() => {
                      onDraftChange({ text: suggestion })
                      replyRef.current?.focus()
                    }}
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="k-home-foot">
        {!isQuestion && (
          <input
            ref={replyRef as RefObject<HTMLInputElement | null>}
            className="k-home-reply"
            type="text"
            value={draft.text}
            placeholder={t('home.placeholder.reply')}
            aria-label={t('home.placeholder.reply')}
            aria-keyshortcuts="R"
            dir="auto"
            disabled={busy}
            onChange={(e) => onDraftChange({ text: e.target.value })}
          />
        )}
        <div className="k-home-actions">
          <button
            type="button"
            className="k-home-btn k-home-btn--quiet"
            aria-keyshortcuts="L"
            disabled={busy}
            onClick={onLater}
          >
            <span>{t('home.actions.later')}</span>
          </button>
          {isApproval ? (
            <button type="button" className="k-home-btn" disabled={busy} onClick={onDecline}>
              <span>{t('home.actions.decline')}</span>
            </button>
          ) : !isReport ? (
            <button
              type="button"
              className="k-home-btn k-home-btn--quiet"
              title={t('home.actions.archive')}
              disabled={busy}
              onClick={onArchive}
            >
              <Icon icon={Archive01Icon} size={14} />
              <span>{t('home.actions.archive')}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="k-home-btn k-home-btn--send"
            aria-disabled={!primary.ready || busy || undefined}
            disabled={busy}
            onClick={onSend}
          >
            <span>{primaryLabel}</span>
          </button>
        </div>
      </div>
    </>
  )
}

/** In-place confirmation animation after answering (with optional 1.2s Cmd+Z Undo hold). */
export function HomeSentView({
  title,
  detail,
  activity,
  onUndo,
  undoing,
  nextPreview,
  onSkipWait,
}: {
  title: string
  detail: string
  activity?: string | null
  onUndo?: () => void
  undoing?: boolean
  nextPreview?: { title: string; mark?: ReactNode } | null
  onSkipWait?: () => void
}) {
  const { t } = useTranslation('overview')
  const undoKey = formatShortcut('Mod+Z')
  return (
    <div className="k-home-sent-wrap" aria-live="polite">
      <div className="k-home-sent">
        <svg
          className="k-home-sent__mark"
          viewBox="0 0 24 24"
          width="24"
          height="24"
          aria-hidden="true"
        >
          <circle className="k-home-sent__ring" cx="12" cy="12" r="10.25" />
          <path className="k-home-sent__tick" d="m7.6 12.3 3 3 5.8-6.2" pathLength={1} />
        </svg>
        <div className="k-home-sent__text">
          <b>{title}</b>
          <span dir="auto">{detail}</span>
        </div>
        {onUndo && (
          <div className="k-home-sent__undo">
            <Button
              size="sm"
              variant="secondary"
              icon={<Icon icon={RotateLeft01Icon} size={12} />}
              disabled={undoing}
              loading={undoing}
              onClick={onUndo}
            >
              <span className="k-home-btn-inline">
                {t('inbox.answered.undo')}
                <kbd className="k-home-kbd">{undoKey}</kbd>
              </span>
            </Button>
          </div>
        )}
      </div>

      {activity && (
        <div className="k-home-live">
          <TurnDots phase="working" className="size-3.5" />
          <span>{activity}</span>
        </div>
      )}

      {nextPreview && onSkipWait && (
        <button type="button" className="k-home-next" onClick={onSkipWait}>
          <span>{t('inbox.answered.next')}</span>
          {nextPreview.mark}
          <b>{nextPreview.title}</b>
        </button>
      )}
    </div>
  )
}

/** Done view for a completed non-blocking `agentInbox` item (with Reopen). */
export function HomeDoneMessageView({
  item,
  busy,
  onReopen,
  onOpenArtifact,
}: {
  item: AgentInboxItem
  busy?: boolean
  onReopen: () => void
  onOpenArtifact: (artifact: AgentInboxArtifact) => void
}) {
  const { t } = useTranslation('overview')
  const now = useNow()
  const done = item.done
  const answer: AgentInboxAnswer = done?.answer ?? 'archive'
  const chosen =
    typeof answer === 'object' && answer.option
      ? item.options?.find((o) => o.id === answer.option)
      : undefined
  const words = typeof answer === 'object' ? answer.text : undefined
  const label = done?.label || defaultAgentInboxAnswerLabel(item, answer)
  const declined = answer === 'decline'
  const artifacts = done?.artifacts ?? item.artifacts ?? []
  const outcomeLines = done?.outcome
    ? done.outcome
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 4)
    : []

  return (
    <div className="k-home-done">
      {item.context && (
        <HomeContextMarkdown
          markdown={item.context}
          done
          projectPath={item.projectPath}
          sessionId={item.sessionId}
        />
      )}

      <div className="k-home-chosen">
        <div className="k-home-chosen__row" data-declined={declined || undefined}>
          <Icon icon={declined ? Cancel01Icon : Tick02Icon} size={16} />
          <span className="k-home-chosen__label" dir="auto" title={label}>
            {label}
          </span>
          {done?.at && <span className="k-home-chosen__when">{longAgo(done.at, now)}</span>}
        </div>
        {(chosen?.summary ||
          (chosen?.pros?.length ?? 0) > 0 ||
          chosen?.preview ||
          (item.facts && item.facts.length > 0) ||
          words) && (
          <div className="k-home-chosen__body">
            {chosen?.preview && (
              <span className="k-home-chosen__thumb">
                <DecisionPreviewMedia
                  sessionId={item.sessionId}
                  option={toDecisionPreviewOption(chosen, chosen.preview)}
                />
              </span>
            )}
            <div className="k-home-chosen__lines">
              {chosen?.summary && (
                <span className="k-home-chosen__sum" dir="auto">
                  {chosen.summary}
                </span>
              )}
              {chosen?.pros?.slice(0, 2).map((pro) => (
                <span key={pro} className="k-home-opt__line" data-sign="pro">
                  <b aria-hidden="true">+</b>
                  <span dir="auto">{pro}</span>
                </span>
              ))}
              {item.facts?.map((fact, idx) => (
                <span key={`${fact.label}:${idx}`} className="k-home-chosen__fact">
                  <span>{fact.label}</span>
                  <span dir="auto" title={fact.value} data-mono={fact.mono || undefined}>
                    {fact.value}
                  </span>
                </span>
              ))}
              {words && (
                <span className="k-home-chosen__words" dir="auto">
                  “{words}”
                </span>
              )}
            </div>
          </div>
        )}
      </div>

      {(outcomeLines.length > 0 || artifacts.length > 0) && (
        <section className="k-home-since" aria-label={t('home.sinceThen')}>
          <h3 className="k-home-task__label">{t('home.sinceThen')}</h3>
          {outcomeLines.length > 0 && (
            <ul className="k-home-since__list">
              {outcomeLines.map((line, idx) => (
                <li key={idx} dir="auto">
                  {line}
                </li>
              ))}
            </ul>
          )}
          {artifacts.length > 0 && (
            <HomeArtifactChips artifacts={artifacts} onOpen={onOpenArtifact} />
          )}
        </section>
      )}

      <div className="k-home-actions k-home-actions--start">
        <button type="button" className="k-home-btn" disabled={busy} onClick={onReopen}>
          <Icon icon={ArrowTurnBackwardIcon} size={15} />
          <span>{t('home.actions.reopen')}</span>
        </button>
      </div>
    </div>
  )
}

/** Done view for a blocking request answered during this app session (no Reopen). */
export function HomeDoneBlockingView({ item }: { item: DoneBlockingItem }) {
  const now = useNow()
  return (
    <div className="k-home-done">
      {item.context && (
        <HomeContextMarkdown
          markdown={item.context}
          done
          projectPath={item.projectPath}
          sessionId={item.sessionId}
        />
      )}
      <div className="k-home-chosen">
        <div className="k-home-chosen__row" data-declined={item.declined || undefined}>
          <Icon icon={item.declined ? Cancel01Icon : Tick02Icon} size={16} />
          <span className="k-home-chosen__label" dir="auto" title={item.answerLabel}>
            {item.answerLabel}
          </span>
          <span className="k-home-chosen__when">{longAgo(item.answeredAt, now)}</span>
        </div>
        {item.facts && item.facts.length > 0 && (
          <div className="k-home-chosen__body">
            <div className="k-home-chosen__lines">
              {item.facts.map((fact, idx) => (
                <span key={`${fact.label}:${idx}`} className="k-home-chosen__fact">
                  <span>{fact.label}</span>
                  <span dir="auto" title={fact.value} data-mono={fact.mono || undefined}>
                    {fact.value}
                  </span>
                </span>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

/** Full-width enlarged comparison view for a visual `default_chosen` / `pick` message (`F`). */
export function HomeEnlargedPick({
  item,
  value,
  busy,
  onPick,
  onSend,
  onClose,
}: {
  item: AgentInboxItem
  value?: string
  busy?: boolean
  onPick: (id: string) => void
  onSend: () => void
  onClose: () => void
}) {
  const { t } = useTranslation('overview')
  const options = item.options ?? []
  return (
    <div className="k-home-enlarged">
      <header className="k-home-enlarged__head">
        <div className="k-home-enlarged__title">
          <h2 dir="auto">{item.title}</h2>
          {item.context && <p dir="auto">{item.context}</p>}
        </div>
        <div className="k-home-enlarged__actions">
          <button
            type="button"
            className="k-home-btn k-home-btn--send"
            disabled={busy || !value}
            onClick={() => {
              onClose()
              onSend()
            }}
          >
            <span>{t('home.actions.send')}</span>
          </button>
          <button type="button" className="k-home-btn" onClick={onClose}>
            <Icon icon={ArrowShrink01Icon} size={14} />
            <span>{t('home.exitEnlarge')}</span>
            <kbd className="k-home-kbd">Esc</kbd>
          </button>
        </div>
      </header>
      <div
        className="k-home-enlarged__grid"
        style={{ '--home-variant-cols': Math.min(3, Math.max(2, options.length)) } as CSSProperties}
      >
        {options.map((option, i) => {
          const checked = value === option.id
          return (
            <button
              key={option.id}
              type="button"
              role="radio"
              className="k-home-enlarged__card"
              aria-checked={checked}
              onClick={() => onPick(option.id)}
            >
              <div className="k-home-enlarged__media">
                {option.preview ? (
                  <DecisionPreviewMedia
                    sessionId={item.sessionId}
                    option={toDecisionPreviewOption(option, option.preview)}
                  />
                ) : (
                  <span className="k-home-variant__placeholder">
                    {option.summary || option.title}
                  </span>
                )}
              </div>
              <div className="k-home-enlarged__meta">
                <span className="k-home-variant__num k-home-num">{i + 1}</span>
                <b dir="auto">{option.title}</b>
                {option.recommended && (
                  <span className="k-home-badge" data-tone="rec">
                    {t('home.recommended')}
                  </span>
                )}
              </div>
              {option.summary && (
                <p className="k-home-enlarged__sum" dir="auto">
                  {option.summary}
                </p>
              )}
            </button>
          )
        })}
      </div>
    </div>
  )
}
