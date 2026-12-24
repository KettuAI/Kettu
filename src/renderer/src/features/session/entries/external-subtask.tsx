// Work an external Bot's assistant set going beside the conversation, as one row that opens on what
// it did on the way.

import type { Ref } from 'react'
import {
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  DashedLineCircleIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { ExternalSubtask } from '@shared/external-bots'
import type { ToolEntry } from '@shared/thread'
import type { ToolCallLabels } from '@renderer/components/affect/tool-call-card'
import { clockTime, daysBefore, monthDayTime } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { ToolStep } from './themed-step'
import { toolCallStatus } from './tool-call-model'
import { useAutoExpand } from './use-opened'
import './bot-cards.css'

const whenOf = (at: number): string => (daysBefore(at) === 0 ? clockTime(at) : monthDayTime(at))

export function ExternalSubtaskRow({
  ref,
  entry,
  subtask,
  labels,
  className,
}: {
  ref: Ref<HTMLDivElement>
  entry: ToolEntry
  subtask: ExternalSubtask
  labels: Partial<ToolCallLabels>
  className?: string
}) {
  const { t } = useTranslation('session')
  const { open, onOpenChange } = useAutoExpand(false, 'subtask', undefined)
  const status = toolCallStatus(entry.status)
  const over = status !== 'running'
  const { title, at, steps } = subtask
  const icon =
    status === 'success' ? CheckmarkCircle02Icon : over ? CancelCircleIcon : DashedLineCircleIcon
  return (
    <div ref={ref} className={cn('min-w-0', className)}>
      <ToolStep
        data-entry-id={entry.id}
        kind="other"
        name={t(`external.subtask.${status === 'cancelled' ? 'error' : status}`)}
        target={title}
        status={status}
        time={false}
        icon={<HugeiconsIcon icon={icon} strokeWidth={1.9} size={14} aria-hidden />}
        labels={labels}
        chevron="before"
        shine
        open={open}
        onOpenChange={onOpenChange}
        summary={
          <span className="flex min-w-0 items-baseline" title={title}>
            <span className="ks-tool-target min-w-0 truncate" data-counted="" data-search-body="">
              {title}
            </span>
            {over && at !== null && (
              <span className="ks-tool-note shrink-0 whitespace-pre"> · {whenOf(at)}</span>
            )}
          </span>
        }
      >
        {steps.length > 0 && (
          <ul className="ks-substeps">
            {steps.map((step, index) => (
              <li key={index}>
                {step.at !== null && <time>{whenOf(step.at)}</time>}
                <span>{step.text}</span>
              </li>
            ))}
          </ul>
        )}
      </ToolStep>
    </div>
  )
}
