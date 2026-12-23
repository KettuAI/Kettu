import { useTranslation } from 'react-i18next'
import { createBotGroup, putBotInGroupNamed } from '@renderer/stores/bot-groups'
import { useNewBotGroup } from './bot-group-actions'
import { GroupNameDialog } from './group-name-dialog'

/** Names a new Bot group, for the menus of Bots, of their groups and of the Bot heading. */
export function NewBotGroupDialog() {
  const { t } = useTranslation('bots')
  const { open, target } = useNewBotGroup()
  if (!target) return null
  const { hostId, bot, merged } = target

  const create = async (name: string) => {
    if (merged && bot) await putBotInGroupNamed(hostId, bot.id, name)
    else await createBotGroup(hostId, name, bot ? [bot.id] : [])
  }

  return (
    <GroupNameDialog
      open={open}
      target={`${hostId ?? ''}\0${bot?.id ?? ''}`}
      title={t('sidebar.groups.createTitle')}
      hint={bot ? t('sidebar.groups.createAssignHint', { bot: bot.name }) : null}
      placeholder={t('sidebar.groups.namePlaceholder')}
      onOpenChange={(next) => useNewBotGroup.setState({ open: next })}
      onCreate={create}
    />
  )
}
