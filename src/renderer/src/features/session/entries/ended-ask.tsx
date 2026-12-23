import { Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ToolEntry } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { splitQuestion } from './split-question'

/** A question that ended with no answer: why, over the question alone, since its choices are gone. */
export function EndedAsk({ entry }: { entry: ToolEntry }) {
  const { t } = useTranslation('session')
  const { title } = splitQuestion(entry.question ?? entry.title)
  return (
    <div className="ks-answered" data-kind="other">
      <div className="ks-answered__head">
        <Icon icon={Cancel01Icon} size={16} />
        <span className="ks-answered__title">
          {entry.questionEnd
            ? t(`question.ended.${entry.questionEnd}`)
            : t(`permission.answer.${entry.permissionResult as 'cancelled' | 'withdrawn'}`)}
        </span>
      </div>
      <div className="ks-answered__list">
        <span data-selectable="" data-search-body="" className="ks-answered__question">
          {title}
        </span>
      </div>
    </div>
  )
}
