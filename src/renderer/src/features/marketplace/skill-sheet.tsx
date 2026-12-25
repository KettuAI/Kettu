// The confirmation panel of a skill that asks first: the tools it uses without asking and the
// agents it goes to.

import { useState } from 'react'
import { File02Icon, Shield01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { displayTitle } from '@shared/marketplace'
import { settleGet } from '@shared/marketplace-get'
import { HostScopeContext, scopeOfHost, type HostScope } from '@renderer/stores/host-scope'
import { installSkill, type AgentChoice } from './actions'
import { MarketDialog, MarketDialogBody, MarketDialogFoot, MarketDialogHead } from './market-dialog'
import { MarketButton, Tray, TrayLine } from './market-ui'
import { keyOf, useSkillAsks, type Waiting } from './skill-get'
import { skillSubject } from './tile-art'
import { ItemTile } from './tiles'
import { AgentsLine } from './who-shelf'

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
  const { t } = useTranslation('marketplace')
  const [agents, setAgents] = useState<AgentChoice>('all')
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
    <MarketDialog
      open
      surface="install"
      onOpenChange={(open) => {
        if (!open) onDone()
      }}
    >
      <MarketDialogHead
        tile={<ItemTile subject={skillSubject(skill.name)} />}
        title={t('get.skillSheet.title', { name: displayTitle(skill.name) })}
        line={byline}
      />
      <MarketDialogBody>
        <Tray>
          {skill.tools.length > 0 ? (
            <TrayLine
              icon={Shield01Icon}
              title={t('get.skillSheet.toolsTitle')}
              line={<code>{skill.tools.join(', ')}</code>}
            />
          ) : (
            <TrayLine icon={File02Icon} title={t('get.skillSheet.noTools')} />
          )}
          {!scope.forBot && <AgentsLine value={agents} forSkills onChange={setAgents} />}
        </Tray>
        {from && (
          <p>{t('get.skillSheet.unchecked', { where: t(`get.skillSheet.where.${from}`) })}</p>
        )}
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton onClick={onDone}>{t('market.do.cancel')}</MarketButton>
        <MarketButton look="main" onClick={install}>
          {t('market.do.install')}
        </MarketButton>
      </MarketDialogFoot>
    </MarketDialog>
  )
}
