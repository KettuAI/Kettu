// The controls a webhook's page and form share: the project it works in, and values that copy.

import { useEffect, useState } from 'react'
import { Copy01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BotChannelProject, BotView } from '@shared/bots'
import { Icon } from '@renderer/components/affect/app-shell'
import { copyOrTell } from '@renderer/lib/clipboard'
import { SetButton, SettingSelect } from '@renderer/features/settings/controls'
import { DIALOG_MONO_FIELD } from '@renderer/features/settings/settings-dialog'
import { useBotsStore } from '@renderer/stores/bots'
import { grantedProjects, projectKey } from './channel-view'
import { PlaceMark } from './grant-rows'

/** The project a webhook's work runs in, or the Bot's own space. */
export function ProjectSelect({
  bot,
  value,
  fullWidth,
  onChange,
}: {
  bot: BotView
  value: BotChannelProject | null
  fullWidth?: boolean
  onChange: (project: BotChannelProject | null) => void
}) {
  const { t } = useTranslation('bots')
  const home = useBotsStore((s) => s.homes[bot.id] ?? null)
  const projects = grantedProjects(bot, value ?? undefined)
  return (
    <SettingSelect
      label={t('manage.webhookPlace')}
      value={value ? projectKey(value) : ''}
      fullWidth={fullWidth}
      className={fullWidth ? undefined : 'kbm-select'}
      options={[
        { value: '', label: t('manage.webhookProjectNone', { name: bot.name }) },
        ...projects.map((project) => ({
          value: projectKey(project),
          label: project.name,
          icon: (
            <PlaceMark
              kind="project"
              hostId={project.hostId}
              path={project.path}
              home={home}
              size={16}
            />
          ),
        })),
      ]}
      onChange={(key) => onChange(projects.find((project) => projectKey(project) === key) ?? null)}
    />
  )
}

function useCopied(): [boolean, (value: string) => void] {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  return [copied, (value) => void copyOrTell(value, () => setCopied(true))]
}

export function CopyButton({ value, quiet }: { value: string; quiet?: boolean }) {
  const { t } = useTranslation('bots')
  const [copied, copy] = useCopied()
  return (
    <SetButton
      size={quiet ? 'md' : 'lg'}
      variant={quiet ? 'ghost' : 'secondary'}
      icon={<Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />}
      onClick={() => copy(value)}
    >
      {copied ? t('manage.webhookCopied') : t('manage.webhookCopy')}
    </SetButton>
  )
}

/** A value in the code face that copies, as an address or a secret. */
export function CopyField({ value }: { value: string }) {
  return (
    <div className="kettu-sd__inline kettu-sd__linkbox">
      <code className={`${DIALOG_MONO_FIELD} kettu-sd__link kbh-value`} data-selectable="">
        {value}
      </code>
      <CopyButton value={value} />
    </div>
  )
}
