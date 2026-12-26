// The question before a sync that lets agents use more tools without asking.

import { Shield01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { skillTitle } from '@shared/marketplace'
import { ConfirmDialog } from './dialogs'
import { syncLocalSkills, useLocalSkillAsks } from './local-skill-sync'
import { Tray, TrayLine } from './market-ui'

export function LocalSkillSyncDialog() {
  const { t } = useTranslation('marketplace')
  const waiting = useLocalSkillAsks((s) => s.waiting)
  if (!waiting) return null
  const { scope, asks } = waiting
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) useLocalSkillAsks.setState({ waiting: null })
      }}
      title={t('skills.source.askTitle')}
      body={t('skills.source.askBody')}
      note={
        <Tray>
          {asks.map(({ skill, tools }) => (
            <TrayLine
              key={skill.id}
              icon={Shield01Icon}
              title={skillTitle(skill)}
              line={<code>{tools.join(', ')}</code>}
            />
          ))}
        </Tray>
      }
      confirm={t('skills.source.sync')}
      variant="default"
      action={() =>
        syncLocalSkills(
          scope,
          asks.map((ask) => ask.skill),
          new Map(asks.map((ask) => [ask.skill.id, ask.digest])),
        )
      }
    />
  )
}
