// The explanation beside a permission choice: what the agent can change, whether it runs commands
// and uses the network, and when it asks. The composer, routines and Bot grants all show this one.

import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import {
  effectText,
  isAgentDecided,
  type PermissionEffect as Effect,
} from '@shared/permission-effects'
import './permission-effect.css'

export function PermissionEffect({
  effect,
  source,
  place,
  plugins = false,
}: {
  effect: Effect
  /** Which setting is in effect and why, when the choice beside it does not tell. */
  source?: ReactNode
  place: 'menu' | 'card' | 'note' | 'plain'
  /** Whether a plugin's rules may approve in the user's place. */
  plugins?: boolean
}) {
  const { t } = useTranslation('permissions')
  const files = t(effectText('files', effect, plugins))
  return (
    <div className="k-peff" data-place={place} aria-live="polite">
      {source && <span className="k-peff__source">{source}</span>}
      {isAgentDecided(effect) ? (
        <span>{t('agentDecides')}</span>
      ) : (
        <dl className="k-peff__facts">
          <div>
            <dt>{t('files.label')}</dt>
            <dd>
              {effect.botFolders
                ? t('join', { first: files, second: t('files.botFolders') })
                : files}
            </dd>
          </div>
          <div>
            <dt>{t('run.label')}</dt>
            <dd>
              {t('join', {
                first: t(effectText('commands', effect, plugins)),
                second: t(effectText('network', effect, plugins)),
              })}
            </dd>
          </div>
          <div>
            <dt>{t('asks.label')}</dt>
            <dd>
              {effect.ownRules
                ? t('join', { first: t(`asks.${effect.asks}`), second: t('asks.ownRules') })
                : t(`asks.${effect.asks}`)}
            </dd>
          </div>
        </dl>
      )}
    </div>
  )
}

/** A workflow's level, which each step's agent applies its own way. */
export function WorkflowPermissionEffect() {
  const { t } = useTranslation('permissions')
  return (
    <div className="k-peff" data-place="menu" aria-live="polite">
      {t('workflow')}
    </div>
  )
}
