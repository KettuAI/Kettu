// The confirmation panel of a skill that asks first: the tools it uses without asking and the
// agents it goes to.

import { useState } from 'react'
import { Alert02Icon, CommandLineIcon, InformationCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { settleGet } from '@shared/marketplace-get'
import { displayTitle } from '@shared/marketplace'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog } from '@renderer/components/ui/dialog'
import { SetButton } from '@renderer/features/settings/controls'
import {
  SettingsDialogContent,
  SettingsDialogHeader,
} from '@renderer/features/settings/settings-dialog'
import { HostScopeContext, scopeOfHost, type HostScope } from '@renderer/stores/host-scope'
import { installSkill, type AgentChoice } from './actions'
import { AgentPicker } from './install'
import { Group, Line } from './plugin-install'
import { keyOf, useSkillAsks, type Waiting } from './skill-get'

/** Draws the panel of the skill first in line; mounted once in the Marketplace. */
export function SkillSheetHost() {
  const head = useSkillAsks((s) => s.queue.entries[0] ?? null)
  if (!head) return null
  const done = () => useSkillAsks.setState((s) => ({ queue: settleGet(s.queue, head) }))
  const scope = { ...scopeOfHost(head.hostId), forBot: head.forBot }
  return (
    <HostScopeContext.Provider value={scope}>
      <SkillSheet key={keyOf(head)} skill={head} scope={scope} onDone={done} />
    </HostScopeContext.Provider>
  )
}

function SkillSheet({
  skill,
  scope,
  onDone,
}: {
  skill: Waiting
  scope: HostScope
  onDone: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const [agents, setAgents] = useState<AgentChoice>('all')
  const name = displayTitle(skill.name)
  const from =
    skill.source.kind === 'github'
      ? 'github'
      : skill.source.kind === 'local'
        ? 'folder'
        : skill.trust === 'community'
          ? 'community'
          : null
  const byline =
    from === 'github'
      ? t('get.skillSheet.fromGithub', { source: skill.sourceLabel })
      : from === 'folder'
        ? t('get.skillSheet.fromFolder')
        : from === 'community'
          ? t('get.skillSheet.fromCommunity', { source: skill.sourceLabel })
          : t('get.skillSheet.fromCatalog', { source: skill.sourceLabel })
  const install = () => {
    onDone()
    void installSkill(scope, skill.source, agents, skill.busyId)
  }
  return (
    <Dialog
      protected
      surface="install"
      open
      onOpenChange={(open) => {
        if (!open) onDone()
      }}
    >
      <SettingsDialogContent className="mx-sheet-dialog">
        <SettingsDialogHeader title={t('get.skillSheet.title', { name })}>
          {byline}
        </SettingsDialogHeader>
        <div className="mx-sheet-body">
          {skill.tools.length > 0 ? (
            <Group heading={t('get.skillSheet.toolsTitle')}>
              {skill.tools.map((tool) => (
                <Line
                  key={tool}
                  icon={CommandLineIcon}
                  title={<code className="k-mkt-mono">{tool}</code>}
                />
              ))}
            </Group>
          ) : (
            <Line icon={InformationCircleIcon} title={t('get.skillSheet.noTools')} />
          )}
          {!scope.forBot && (
            <Group heading={`${t('get.skillSheet.agents')} · ${t('get.skillSheet.agentsWhen')}`}>
              <AgentPicker
                value={agents}
                onChange={setAgents}
                label={t('get.skillSheet.agents')}
                forSkills
              />
            </Group>
          )}
        </div>
        <div className="mx-sheet-foot">
          <span className="mx-sheet-foot__note">
            {from && (
              <>
                <Icon icon={Alert02Icon} size={14} />
                <span>
                  {t('get.skillSheet.unchecked', { where: t(`get.skillSheet.where.${from}`) })}
                </span>
              </>
            )}
          </span>
          <div className="mx-sheet-foot__acts">
            <SetButton size="md" variant="ghost" onClick={onDone}>
              {t('common:actions.cancel')}
            </SetButton>
            <SetButton size="md" variant="primary" onClick={install}>
              {t('get.verb.install')}
            </SetButton>
          </div>
        </div>
      </SettingsDialogContent>
    </Dialog>
  )
}
