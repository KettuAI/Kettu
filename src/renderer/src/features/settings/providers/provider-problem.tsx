import { useTranslation } from 'react-i18next'
import type { ProviderProblem } from './provider-problem-kind'

export function ProviderProblemLabel({ problem }: { problem: ProviderProblem }) {
  const { t } = useTranslation('settings')
  return (
    <span className="kmp-st" data-tone={problem.kind === 'notRunning' ? 'warn' : 'bad'}>
      <i />
      {t(`providers.problem.${problem.kind}`)}
    </span>
  )
}
