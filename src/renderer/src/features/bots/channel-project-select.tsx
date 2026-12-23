// The granted project a channel's group chats work in, or the Bot's own workspace.

import { useTranslation } from 'react-i18next'
import type { BotChannelProject, BotView } from '@shared/bots'
import { SettingSelect } from '@renderer/features/settings/controls'
import { useBotsStore } from '@renderer/stores/bots'
import { grantedProjects, projectKey } from './channel-view'
import { PlaceMark } from './grant-rows'

export function ProjectSelect({
  bot,
  project,
  onChange,
}: {
  bot: BotView
  project: BotChannelProject | null
  onChange: (project: BotChannelProject | null) => void
}) {
  const { t } = useTranslation('bots')
  const home = useBotsStore((s) => s.homes[bot.id] ?? null)
  const projects = grantedProjects(bot, project ?? undefined)
  return (
    <SettingSelect
      label={t('channel.project')}
      value={project ? projectKey(project) : ''}
      className="kbm-select"
      options={[
        { value: '', label: t('channel.projectNone', { name: bot.name }) },
        ...projects.map((item) => ({
          value: projectKey(item),
          label: item.name,
          icon: (
            <PlaceMark kind="project" hostId={item.hostId} path={item.path} home={home} size={16} />
          ),
        })),
      ]}
      onChange={(value) => onChange(projects.find((item) => projectKey(item) === value) ?? null)}
    />
  )
}
