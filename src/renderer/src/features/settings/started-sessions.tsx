// 设置 › 智能体 › 智能体开的会话：配置单个会话的智能体最多同时工作的子会话数，以及每条用户消息后的回报唤醒次数（均为宿主级配置）。

import { useTranslation } from 'react-i18next'
import type { StartedLimitKey } from '@shared/started-sessions'
import type { SettingId } from '@shared/settings-catalog'
import type { GroupDef, RowDef } from './model'
import { GroupNote } from './rows'
import { LimitField } from './started-rows'

const ROWS: readonly { key: StartedLimitKey; setting: SettingId }[] = [
  { key: 'working', setting: 'agents.started-working' },
  { key: 'reports', setting: 'agents.started-reports' },
]

/** The group of limits, under Idle sessions. */
export function useStartedSessionRows(): RowDef[] {
  const { t } = useTranslation('settings')
  const group: GroupDef = {
    id: 'started-sessions',
    label: t('agents.started.group'),
    note: <GroupNote>{t('agents.started.note')}</GroupNote>,
  }
  return ROWS.map(({ key, setting }) => ({
    id: `started-${key}`,
    setting,
    group,
    render: () => <LimitField limit={key} label={t(`agents.started.${key}.name`)} />,
  }))
}
