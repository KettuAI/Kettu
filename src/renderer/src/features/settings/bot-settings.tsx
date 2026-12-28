// Settings › Bots: manage/create Bots, host-wide concurrency cap, and agent handoff switch.

import { useTranslation } from 'react-i18next'
import type { GroupDef, RowDef } from './model'
import { BotAllowHandoffSwitch, BotManageRow, BotMaxConcurrentField } from './bot-settings-rows'
import { GroupNote } from './rows'

/** Rows for Settings › Bots. */
export function useBotSettingsRows(): RowDef[] {
  const { t } = useTranslation(['settings', 'bots'])
  const manageGroup: GroupDef = {
    id: 'bots-manage',
    label: t('settings:sections.bots'),
    unlabeled: true,
  }
  const workGroup: GroupDef = {
    id: 'work',
    label: t('settings:bots.groups.work'),
    note: <GroupNote>{t('settings:agents.bots.note')}</GroupNote>,
  }
  return [
    {
      id: 'bots-manage',
      setting: 'agents.bots-manage',
      group: manageGroup,
      layout: 'block',
      render: (text) => <BotManageRow text={text} />,
    },
    {
      id: 'bots-max-concurrent',
      setting: 'agents.bots-max-concurrent',
      group: workGroup,
      render: () => <BotMaxConcurrentField label={t('settings:agents.bots.maxConcurrent.name')} />,
    },
    {
      id: 'bots-allow-handoff',
      setting: 'agents.bots-allow-handoff',
      group: workGroup,
      render: () => <BotAllowHandoffSwitch label={t('settings:agents.bots.allowHandoff.name')} />,
    },
  ]
}
