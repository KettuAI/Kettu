// The rows of Settings › Agents › Sessions agents start.

import { useTranslation } from 'react-i18next'
import {
  STARTED_LIMIT_MAX,
  STARTED_LIMIT_MIN,
  type StartedLimitKey,
} from '@shared/started-sessions'
import { parseStartedLimit, resolveStartedLimitCommit } from '@shared/settings-draft-input'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, SetInput } from './controls'
import { useApply } from './use-apply'
import { useBlurCommitDraft } from './use-blur-commit-draft'

/** One optional limit as a number field (empty = unlimited): applies on Enter or blur, Esc reverts. */
export function LimitField({ limit, label }: { limit: StartedLimitKey; label: string }) {
  const { t } = useTranslation('settings')
  const { useSettingsStore } = useHostScope()
  const value = useSettingsStore((s) => s.settings.startedSessions[limit])
  const [apply, error] = useApply()
  const shown = value === null ? '' : String(value)
  const { draft, inputProps } = useBlurCommitDraft({
    value: shown,
    onCommit: (currentDraft) => {
      const resolved = resolveStartedLimitCommit(currentDraft, value)
      if (resolved.changed) apply({ startedSessions: { [limit]: resolved.value } })
      return resolved.outcome
    },
  })
  const invalid = draft !== null && draft.trim() !== '' && parseStartedLimit(draft) === null
  return (
    <>
      <ControlError
        error={
          invalid
            ? t('agents.started.invalid', { min: STARTED_LIMIT_MIN, max: STARTED_LIMIT_MAX })
            : error
        }
      />
      <SetInput
        aria-label={label}
        aria-invalid={invalid || undefined}
        placeholder={t('agents.started.unlimited')}
        inputMode="numeric"
        maxLength={3}
        spellCheck={false}
        autoComplete="off"
        className="k-input--short"
        {...inputProps}
      />
    </>
  )
}
