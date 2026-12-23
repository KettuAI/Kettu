// Single-layer Decision Desk views for non-blocking `agentInbox` items (`hand_off`,
// `default_chosen`, `report`, `failed`), inline Sent confirmation with Undo hold,
// and enlarged visual pick comparison (`F`).

import type { CSSProperties, ReactNode, RefObject } from 'react'
import {
  Alert02Icon,
  Archive03Icon,
  ArrowExpand01Icon,
  ArrowShrink01Icon,
  ArrowUpRight01Icon,
  File01Icon,
  Link01Icon,
  RotateLeft01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  AgentInboxArtifact,
  AgentInboxFact,
  AgentInboxItem,
  AgentInboxOption,
  AgentInboxOptionPreview,
} from '@shared/agent-inbox'
import type { DecisionOption } from '@shared/decision'
import { homeMessageViewModeOf, resolveHomeMessagePrimary } from '@shared/home-inbox'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import {
  BotGrantedFoldersContext,
  ProjectPathContext,
  useBotGrantedFileRoots,
} from '@renderer/features/files/file-refs'
import { DecisionPreviewMedia } from '@renderer/features/session/decision/decision-preview'
import { Markdown } from '@renderer/features/session/markdown'
import { SessionIdContext } from '@renderer/features/session/media/grants'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { hostOfPath } from '@renderer/lib/host-paths'
import { formatShortcut } from '@renderer/lib/platform'
import { useSessionsStore } from '@renderer/stores/sessions'
import type { MessageDraft } from './home-helpers'
import { StageActionDock } from './home-blocking-detail'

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

export function HomeContextMarkdown({
  markdown,
  projectPath,
  sessionId,
}: {
  markdown: string
  projectPath?: string | null
  sessionId?: string | null
}) {
  const summary = useSessionsStore((s) => (sessionId ? s.byId[sessionId] : undefined))
  const hostId = projectPath ? hostOfPath(projectPath) : null
  const botGrantedFolders = useBotGrantedFileRoots(summary, hostId)
  const body = <Markdown markdown={markdown} className="markdown-compact" />
  const withGrants =
    botGrantedFolders.length > 0 ? (
      <BotGrantedFoldersContext value={botGrantedFolders}>{body}</BotGrantedFoldersContext>
    ) : (
      body
    )
  const withSession = sessionId ? (
    <SessionIdContext value={sessionId}>{withGrants}</SessionIdContext>
  ) : (
    withGrants
  )
  const content = projectPath ? (
    <ProjectPathContext value={projectPath}>{withSession}</ProjectPathContext>
  ) : (
    withSession
  )
  return (
    <div className="k-ov-context-md" dir="auto">
      {content}
    </div>
  )
}

/** Flat hairline key-value facts table (zero nested card borders). */
export function HomeFacts({ facts }: { facts: readonly AgentInboxFact[] }) {
  if (facts.length === 0) return null
  return (
    <dl className="k-ov-facts">
      {facts.map((fact, idx) => (
        <div key={`${fact.label}:${idx}`} className="k-ov-fact-row">
          <dt className="k-ov-fact-row__k">{fact.label}</dt>
          <dd
            className="k-ov-fact-row__v"
            dir="auto"
            title={fact.value}
            data-mono={fact.mono || undefined}
          >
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
    <div className="k-ov-ctx-chips">
      {artifacts.map((art) => (
        <button
          key={art.id}
          type="button"
          className="k-ov-ctx-chip"
          title={art.title}
          onClick={() => onOpen(art)}
        >
          <Icon icon={File01Icon} size={14} />
          <span className="truncate" dir="auto">
            {art.title}
          </span>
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
    <div className="k-ov-options" role="radiogroup">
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
            className="k-ov-opt"
            data-option={option.id}
            aria-checked={checked}
            aria-keyshortcuts={i < 4 ? String(i + 1) : undefined}
            onClick={() => onPick(option.id)}
          >
            <span className="k-ov-opt__num k-ov-num" aria-hidden="true">
              {i + 1}
            </span>
            <span className="k-ov-opt__body">
              <span className="k-ov-opt__head">
                <span className="k-ov-opt__title" dir="auto">
                  {option.title}
                </span>
                {option.recommended && (
                  <span className="k-ov-pill" data-tone="primary">
                    {recommendedLabel}
                  </span>
                )}
              </span>
              {option.summary && (
                <span className="k-ov-opt__sum" dir="auto">
                  {option.summary}
                </span>
              )}
              {lines.length > 0 && (
                <span className="k-ov-opt__pros">
                  {lines.map(([sign, text], idx) => (
                    <span
                      key={`${sign}:${idx}`}
                      className="k-ov-opt__line"
                      data-sign={sign === '+' ? 'pro' : 'con'}
                    >
                      <b aria-hidden="true">{sign}</b>
                      <span dir="auto">{text}</span>
                    </span>
                  ))}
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
    <div className="k-ov-variants-wrap">
      {onEnlarge && (
        <div className="k-ov-variants__bar">
          <Button variant="ghost" size="xs" onClick={onEnlarge}>
            <Icon icon={ArrowExpand01Icon} size={13} />
            <span>{t('home.enlargeCompare')}</span>
            <kbd className="k-ov-kbd">F</kbd>
          </Button>
        </div>
      )}
      <div
        className="k-ov-variants"
        role="radiogroup"
        style={{ '--ov-variant-cols': cols } as CSSProperties}
      >
        {options.map((option, i) => {
          const checked = value === option.id
          return (
            <button
              key={option.id}
              type="button"
              role="radio"
              className="k-ov-variant"
              data-option={option.id}
              aria-checked={checked}
              aria-keyshortcuts={i < 4 ? String(i + 1) : undefined}
              onClick={() => onPick(option.id)}
            >
              <span className="k-ov-variant__top">
                <span className="k-ov-opt__num k-ov-num" aria-hidden="true">
                  {i + 1}
                </span>
                {option.recommended && (
                  <span className="k-ov-pill" data-tone="primary">
                    {recommendedLabel}
                  </span>
                )}
              </span>
              <span className="k-ov-variant__thumb">
                {option.preview ? (
                  <DecisionPreviewMedia
                    sessionId={sessionId}
                    option={toDecisionPreviewOption(option, option.preview)}
                  />
                ) : (
                  <span className="k-ov-variant__placeholder" dir="auto">
                    {option.summary || option.title}
                  </span>
                )}
              </span>
              <span className="k-ov-variant__title" dir="auto" title={option.title}>
                {option.title}
              </span>
              {option.summary && (
                <span className="k-ov-variant__sum" dir="auto" title={option.summary}>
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
  header: ReactNode
  contextChips?: ReactNode
  draft: MessageDraft
  busy: boolean
  replyRef: RefObject<HTMLInputElement | HTMLTextAreaElement | null>
  onDraftChange: (patch: Partial<MessageDraft>) => void
  onSend: () => void
  onDecline: () => void
  onArchive: () => void
  onLater: () => void
  onEnlarge?: () => void
}

/** Single-layer body + sticky unified action dock for a non-blocking `agentInbox` item. */
export function HomeAgentMessageBody({
  item,
  header,
  contextChips,
  draft,
  busy,
  replyRef,
  onDraftChange,
  onSend,
  onDecline,
  onArchive,
  onLater,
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
  const shortcut = formatShortcut('Mod+Enter')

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
    <div className="k-ov-stage-shell">
      <div className="k-ov-stage-scroll">
        <div className="k-ov-stage-inner">
          {header}

          {item.context && (
            <HomeContextMarkdown
              markdown={item.context}
              projectPath={item.projectPath}
              sessionId={item.sessionId}
            />
          )}

          {item.kind === 'default_chosen' && (
            <p className="k-ov-nonblocking-hint">{t('home.defaultChosenHint')}</p>
          )}

          {item.link && (
            <a className="k-ov-link-card" {...sessionLinkProps(item.link.url, item.sessionId)}>
              <span className="k-ov-link-card__icon" aria-hidden="true">
                <Icon icon={Link01Icon} size={15} />
              </span>
              <span className="k-ov-link-card__body">
                <span className="k-ov-link-card__label" dir="auto">
                  {item.link.label}
                </span>
                <span className="k-ov-link-card__sub" dir="auto">
                  {item.link.subtitle || linkHostOf(item.link.url)}
                </span>
              </span>
              <span className="k-ov-link-card__arrow" aria-hidden="true">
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

          {isQuestion && (
            <div className="k-ov-free">
              <textarea
                ref={replyRef as RefObject<HTMLTextAreaElement | null>}
                className="k-ov-note-area"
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
                <div className="k-ov-quick-chips" role="group" aria-label={t('home.suggestions')}>
                  {item.suggestions.slice(0, 6).map((suggestion) => (
                    <button
                      key={suggestion}
                      type="button"
                      className="k-ov-quick-chip"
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

          {contextChips}
        </div>
      </div>

      <StageActionDock
        noteRef={isQuestion ? undefined : replyRef}
        noteValue={isQuestion ? undefined : draft.text}
        notePlaceholder={t('workbench.stage.notePlaceholder')}
        noteDisabled={busy}
        onNoteChange={isQuestion ? undefined : (text) => onDraftChange({ text })}
        onNoteEnter={isQuestion ? undefined : onSend}
      >
        <Button variant="ghost" size="sm" aria-keyshortcuts="L" disabled={busy} onClick={onLater}>
          <span>{t('home.actions.later')}</span>
          <kbd className="k-ov-kbd">L</kbd>
        </Button>
        {isApproval ? (
          <Button
            variant="outline"
            size="sm"
            data-ov-secondary=""
            disabled={busy}
            onClick={onDecline}
          >
            <span>{t('home.actions.decline')}</span>
          </Button>
        ) : !isReport ? (
          <Button
            variant="outline"
            size="sm"
            title={t('home.actions.archive')}
            disabled={busy}
            onClick={onArchive}
          >
            <Icon icon={Archive03Icon} size={13} />
            <span>{t('home.actions.archive')}</span>
          </Button>
        ) : null}
        <Button
          variant="default"
          size="sm"
          data-ov-primary=""
          aria-disabled={!primary.ready || busy || undefined}
          disabled={busy}
          onClick={onSend}
        >
          <span>{primaryLabel}</span>
          <kbd className="k-ov-kbd">{shortcut}</kbd>
        </Button>
      </StageActionDock>
    </div>
  )
}

/** In-place confirmation animation after answering (with optional 1.2s Cmd+Z Undo hold). */
export function HomeSentView({
  title,
  detail,
  tone = 'success',
  activity,
  onUndo,
  undoLabel,
  undoing,
  onDismiss,
  dismissLabel,
  nextPreview,
  onSkipWait,
}: {
  title: string
  detail: string
  tone?: 'success' | 'warning'
  activity?: string | null
  onUndo?: () => void
  undoLabel?: string
  undoing?: boolean
  onDismiss?: () => void
  dismissLabel?: string
  nextPreview?: { title: string; mark?: ReactNode } | null
  onSkipWait?: () => void
}) {
  const { t } = useTranslation('overview')
  const undoKey = formatShortcut('Mod+Z')
  return (
    <div className="k-ov-sent-wrap" aria-live="polite">
      <div className="k-ov-sent" data-tone={tone}>
        {tone === 'warning' ? (
          <span className="k-ov-sent__mark inline-flex" aria-hidden="true">
            <Icon icon={Alert02Icon} size={20} />
          </span>
        ) : (
          <svg
            className="k-ov-sent__mark"
            viewBox="0 0 24 24"
            width="24"
            height="24"
            aria-hidden="true"
          >
            <circle className="k-ov-sent__ring" cx="12" cy="12" r="10.25" />
            <path className="k-ov-sent__tick" d="m7.6 12.3 3 3 5.8-6.2" pathLength={1} />
          </svg>
        )}
        <div className="k-ov-sent__text">
          <b>{title}</b>
          <span dir="auto">{detail}</span>
        </div>
        {(onUndo || onDismiss) && (
          <div className="k-ov-sent__undo">
            {onDismiss && (
              <Button size="sm" variant="ghost" disabled={undoing} onClick={onDismiss}>
                <span>{dismissLabel ?? t('inbox.answered.undoDismiss')}</span>
              </Button>
            )}
            {onUndo && (
              <Button size="sm" variant="outline" disabled={undoing} onClick={onUndo}>
                <Icon icon={RotateLeft01Icon} size={13} />
                <span>{undoLabel ?? t('inbox.answered.undo')}</span>
                <kbd className="k-ov-kbd">{undoKey}</kbd>
              </Button>
            )}
          </div>
        )}
      </div>

      {activity && (
        <div className="k-ov-live-pill">
          <TurnDots phase="working" className="size-3.5" />
          <span>{activity}</span>
        </div>
      )}

      {nextPreview && onSkipWait && (
        <button type="button" className="k-ov-next" onClick={onSkipWait}>
          <span>{t('inbox.answered.next')}</span>
          {nextPreview.mark}
          <b>{nextPreview.title}</b>
        </button>
      )}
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
    <div className="k-ov-enlarged">
      <header className="k-ov-enlarged__head">
        <div className="k-ov-enlarged__title">
          <h2 dir="auto">{item.title}</h2>
          {item.context && <p dir="auto">{item.context}</p>}
        </div>
        <div className="k-ov-enlarged__actions">
          <Button
            variant="default"
            size="sm"
            disabled={busy || !value}
            onClick={() => {
              onClose()
              onSend()
            }}
          >
            <span>{t('home.actions.send')}</span>
          </Button>
          <Button variant="outline" size="sm" onClick={onClose}>
            <Icon icon={ArrowShrink01Icon} size={14} />
            <span>{t('home.exitEnlarge')}</span>
            <kbd className="k-ov-kbd">Esc</kbd>
          </Button>
        </div>
      </header>
      <div
        className="k-ov-enlarged__grid"
        style={{ '--ov-variant-cols': Math.min(3, Math.max(2, options.length)) } as CSSProperties}
      >
        {options.map((option, i) => {
          const checked = value === option.id
          return (
            <button
              key={option.id}
              type="button"
              role="radio"
              className="k-ov-variant k-ov-variant--large"
              aria-checked={checked}
              aria-keyshortcuts={i < 4 ? String(i + 1) : undefined}
              onClick={() => onPick(option.id)}
            >
              <span className="k-ov-variant__top">
                <span className="k-ov-opt__num k-ov-num" aria-hidden="true">
                  {i + 1}
                </span>
                {option.recommended && (
                  <span className="k-ov-pill" data-tone="primary">
                    {t('home.recommended')}
                  </span>
                )}
              </span>
              <span className="k-ov-variant__thumb">
                {option.preview ? (
                  <DecisionPreviewMedia
                    sessionId={item.sessionId}
                    option={toDecisionPreviewOption(option, option.preview)}
                  />
                ) : (
                  <span className="k-ov-variant__placeholder" dir="auto">
                    {option.summary || option.title}
                  </span>
                )}
              </span>
              <span className="k-ov-variant__title" dir="auto">
                {option.title}
              </span>
              {option.summary && (
                <span className="k-ov-variant__sum" dir="auto">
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
