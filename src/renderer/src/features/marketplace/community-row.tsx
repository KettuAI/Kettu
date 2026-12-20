// Community Marketplace row component, split from community.tsx so the directory avoids loading detail views eagerly.

import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import {
  communityDescription,
  communityName,
  kettuId,
  type CommunityItem,
} from '@shared/market-community'
import type { PublishKind } from '@shared/market-publish'
import { Button } from '@renderer/components/affect/button'
import { useHostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { installSkill, type AgentChoice } from './actions'
import { useBusy, useInstallsLabel, useKept, useKeptSkill } from './hooks'
import { AgentPicker } from './install'
import { itemKey } from './model'
import { PluginRowAction } from './plugin-ui'
import {
  AddControl,
  ItemRow,
  KindTag,
  Publisher,
  StepsCount,
  StepsLine,
  type ItemKind,
} from './rows'
import { communitySubject } from './tile-art'
import { ThemeRowAction } from './theme-cards'
import { addCommunityWorkflow, useListingWorkflow } from './workflow-actions'

const KIND = {
  skill: 'skill',
  workflow: 'workflow',
  plugin: 'plugin',
  'mcp-server': 'mcp',
  'agent-plugin': 'plugin',
  theme: 'theme',
  'avatar-pack': 'avatarPack',
} as const satisfies Record<PublishKind, ItemKind>

export function CommunityRow({
  item,
  tab,
  fresh,
}: {
  item: CommunityItem
  tab: MarketplaceTab
  fresh?: boolean
}) {
  const { i18n } = useTranslation('marketplace')
  const locale = i18n.language
  const name = communityName(item, locale)
  const installs = useInstallsLabel()(item.installs)
  const open = () => openMarketplace({ item: itemKey({ kind: 'community', id: item.id }), tab })
  const steps = item.kind === 'workflow' ? (item.steps ?? []) : []
  return (
    <ItemRow
      title={name}
      subject={communitySubject(item)}
      meta={
        <>
          <KindTag kind={KIND[item.kind]} />
          <Publisher name={item.handle} kettu={item.official} />
          {steps.length > 0 && <StepsCount count={steps.length} />}
          {installs && <span>{installs}</span>}
        </>
      }
      line={communityDescription(item, locale)}
      extra={steps.length > 0 ? <StepsLine names={steps} waits={item.waits ?? []} /> : undefined}
      fresh={fresh}
      onOpen={open}
      end={<CommunityAction item={item} name={name} tab={tab} onOpen={open} />}
    />
  )
}

function CommunityAction({
  item,
  name,
  tab,
  onOpen,
}: {
  item: CommunityItem
  name: string
  tab: MarketplaceTab
  onOpen: () => void
}) {
  if (item.kind === 'skill') return <SkillAction item={item} name={name} onOpen={onOpen} />
  if (item.kind === 'workflow')
    return <WorkflowAction item={item} name={name} tab={tab} onOpen={onOpen} />
  if (item.kind === 'agent-plugin') return <PluginRowAction item={item} onOpen={onOpen} />
  if (item.kind === 'theme') return <ThemeRowAction item={item} name={name} />
  if (item.kind === 'mcp-server') return <ServerAction item={item} name={name} onOpen={onOpen} />
  return null
}

function SkillAction({
  item,
  name,
  onOpen,
}: {
  item: CommunityItem
  name: string
  onOpen: () => void
}) {
  const { t } = useTranslation('marketplace')
  const id = kettuId(item.id)
  const kept = useKeptSkill(id)
  const busy = useBusy(busyKey('skill', id))
  return (
    <AddControl
      name={name}
      label={t('row.add')}
      state={busy ? 'busy' : kept ? 'on' : 'off'}
      onOpen={onOpen}
      form={(close) => <SkillForm item={item} onDone={close} />}
    />
  )
}

/** Quick skill install form allowing the user to pick target agents before host installation. */
export function CommunitySkillForm({
  item,
  onDone,
}: {
  item: Pick<CommunityItem, 'id' | 'name' | 'locales'>
  onDone: () => void
}) {
  const { t, i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const [agents, setAgents] = useState<AgentChoice>('all')
  const submit = (event: FormEvent) => {
    event.preventDefault()
    onDone()
    void installSkill(scope, { kind: 'kettu', id: item.id }, agents, kettuId(item.id))
  }
  return (
    <form className="k-mkt-install" onSubmit={submit}>
      <b>{t('install.title', { name: communityName(item, i18n.language) })}</b>
      <span>{t('community.skillNote')}</span>
      <div className="k-mkt-install__field">
        <small>{t('install.useIn')}</small>
        <AgentPicker value={agents} onChange={setAgents} label={t('install.useIn')} forSkills />
      </div>
      <Button size="sm" type="submit">
        {t('install.submit')}
      </Button>
    </form>
  )
}

const SkillForm = CommunitySkillForm

function WorkflowAction({
  item,
  name,
  tab,
  onOpen,
}: {
  item: CommunityItem
  name: string
  tab: MarketplaceTab
  onOpen: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const added = useListingWorkflow(item.id)
  const busy = useBusy(busyKey('community', item.id))
  return (
    <AddControl
      name={name}
      label={t('row.add')}
      state={busy ? 'busy' : added ? 'on' : 'off'}
      onOpen={onOpen}
      onAdd={() => void addCommunityWorkflow(scope, item, { tab })}
    />
  )
}

function ServerAction({
  item,
  name,
  onOpen,
}: {
  item: CommunityItem
  name: string
  onOpen: () => void
}) {
  const { t } = useTranslation('marketplace')
  const id = kettuId(item.id)
  const kept = useKept(id)
  const busy = useBusy(busyKey('mcp', id))
  return (
    <AddControl
      name={name}
      label={t('row.install')}
      state={busy ? 'busy' : kept ? 'on' : 'off'}
      onOpen={onOpen}
      onAdd={onOpen}
    />
  )
}
