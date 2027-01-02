// Single-decision options list inside an Inbox message (`item.options`).
// Renders clickable option buttons with optional recommended badge, summary, pros/cons, and media
// previews (kept outside the `<button>` for valid HTML/a11y).

import { Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentInboxOption, AgentInboxOptionPreview } from '@shared/agent-inbox'
import type { DecisionOption } from '@shared/decision'
import { Icon } from '@renderer/components/affect/app-shell'
import { DecisionPreviewMedia } from '@renderer/features/session/decision/decision-preview'
import { ignoreRepeatClick } from './repeat-click'

function toPreviewOption(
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

export function InboxOptionsList({
  options,
  sessionId,
  selectedOptionId,
  interactive,
  disabled,
  onSelect,
}: {
  options: readonly AgentInboxOption[]
  sessionId: string
  selectedOptionId: string | null
  interactive: boolean
  disabled: boolean
  onSelect: (option: AgentInboxOption) => void
}) {
  const { t } = useTranslation('overview')

  return (
    <div
      className="k-ib-dopts"
      data-kettu-region="inbox-options"
      role="group"
      onClickCapture={ignoreRepeatClick}
    >
      {options.map((opt) => {
        const isChosen = selectedOptionId === opt.id
        const hasPros = Boolean(opt.pros && opt.pros.length > 0)
        const hasCons = Boolean(opt.cons && opt.cons.length > 0)
        const button = (
          <button
            type="button"
            className="k-ib-dopt"
            data-option-id={opt.id}
            data-recommended={opt.recommended ? '' : undefined}
            data-chosen={isChosen ? '' : undefined}
            disabled={!interactive || disabled}
            onClick={() => onSelect(opt)}
          >
            <span className="k-ib-dopt__head">
              <span className="k-ib-dopt__title" dir="auto">
                {opt.title}
              </span>
              {opt.recommended && (
                <em className="k-ib-dopt__badge">{t('inbox.items.recommended')}</em>
              )}
              {isChosen && (
                <span className="k-ib-dopt__check" aria-hidden="true">
                  <Icon icon={Tick02Icon} size={14} stroke={2.4} />
                </span>
              )}
            </span>
            {opt.summary && (
              <span className="k-ib-dopt__summary" dir="auto">
                {opt.summary}
              </span>
            )}
            {(hasPros || hasCons) && (
              <ul className="k-ib-dopt__points">
                {opt.pros?.map((pro, idx) => (
                  <li key={`pro:${idx}`} className="k-ib-dopt__point" data-tone="pro">
                    <span className="k-ib-dopt__sign" aria-hidden="true">
                      +
                    </span>
                    <span dir="auto">{pro}</span>
                  </li>
                ))}
                {opt.cons?.map((con, idx) => (
                  <li key={`con:${idx}`} className="k-ib-dopt__point" data-tone="con">
                    <span className="k-ib-dopt__sign" aria-hidden="true">
                      -
                    </span>
                    <span dir="auto">{con}</span>
                  </li>
                ))}
              </ul>
            )}
          </button>
        )

        if (!opt.preview) {
          return (
            <div key={opt.id} className="k-ib-dopt-item">
              {button}
            </div>
          )
        }

        return (
          <div key={opt.id} className="k-ib-dopt-item k-ib-dopt-item--preview">
            <div className="k-ib-dopt__preview">
              <DecisionPreviewMedia
                sessionId={sessionId}
                option={toPreviewOption(opt, opt.preview)}
              />
            </div>
            {button}
          </div>
        )
      })}
    </div>
  )
}
