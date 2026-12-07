// 社区市场列表行组件：与详情页（community.tsx）解耦，避免目录页首屏拖拽详情页与 MCP/Workflow 大模块。

import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { kettuId, type CommunityItem } from '@shared/market-community'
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
import { addCommunityWorkflow, useListingWorkflow } from './workflow-actions'

const KIND = {
  skill: 'skill',
  workflow: 'workflow',
  plugin: 'plugin',
  'mcp-server': 'mcp',
  'agent-plugin': 'plugin',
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
  const installs = useInstallsLabel()(item.installs)
  const open = () => openMarketplace({ item: itemKey({ kind: 'community', id: item.id }), tab })
  const steps = item.kind === 'workflow' ? (item.steps ?? []) : []
  return (
    <ItemRow
      title={item.name}
      subject={communitySubject(item)}
      meta={
        <>
          <KindTag kind={KIND[item.kind]} />
          <Publisher name={item.handle} kettu={item.official} />
          {steps.length > 0 && <StepsCount count={steps.length} />}
          {installs && <span>{installs}</span>}
        </>
      }
      line={item.description || null}
      extra={steps.length > 0 ? <StepsLine names={steps} waits={item.waits ?? []} /> : undefined}
      fresh={fresh}
      onOpen={open}
      end={<CommunityAction item={item} tab={tab} onOpen={open} />}
    />
  )
}

function CommunityAction({
  item,
  tab,
  onOpen,
}: {
  item: CommunityItem
  tab: MarketplaceTab
  onOpen: () => void
}) {
  if (item.kind === 'skill') return <SkillAction item={item} onOpen={onOpen} />
  if (item.kind === 'workflow') return <WorkflowAction item={item} tab={tab} onOpen={onOpen} />
  if (item.kind === 'agent-plugin') return <PluginRowAction item={item} onOpen={onOpen} />
  return <ServerAction item={item} onOpen={onOpen} />
}

function SkillAction({ item, onOpen }: { item: CommunityItem; onOpen: () => void }) {
  const { t } = useTranslation('marketplace')
  const id = kettuId(item.id)
  const kept = useKeptSkill(id)
  const busy = useBusy(busyKey('skill', id))
  return (
    <AddControl
      name={item.name}
      label={t('row.add')}
      state={busy ? 'busy' : kept ? 'on' : 'off'}
      onOpen={onOpen}
      form={(close) => <SkillForm item={item} onDone={close} />}
    />
  )
}

/** 技能快速安装表单：支持选择全部或指定智能体，提交后由主机下载并托管。 */
export function CommunitySkillForm({
  item,
  onDone,
}: {
  item: Pick<CommunityItem, 'id' | 'name'>
  onDone: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [agents, setAgents] = useState<AgentChoice>('all')
  const submit = (event: FormEvent) => {
    event.preventDefault()
    onDone()
    void installSkill(scope, { kind: 'kettu', id: item.id }, agents, kettuId(item.id))
  }
  return (
    <form className="k-mkt-install" onSubmit={submit}>
      <b>{t('install.title', { name: item.name })}</b>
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
  tab,
  onOpen,
}: {
  item: CommunityItem
  tab: MarketplaceTab
  onOpen: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const added = useListingWorkflow(item.id)
  const busy = useBusy(busyKey('community', item.id))
  return (
    <AddControl
      name={item.name}
      label={t('row.add')}
      state={busy ? 'busy' : added ? 'on' : 'off'}
      onOpen={onOpen}
      onAdd={() => void addCommunityWorkflow(scope, item, { tab })}
    />
  )
}

function ServerAction({ item, onOpen }: { item: CommunityItem; onOpen: () => void }) {
  const { t } = useTranslation('marketplace')
  const id = kettuId(item.id)
  const kept = useKept(id)
  const busy = useBusy(busyKey('mcp', id))
  return (
    <AddControl
      name={item.name}
      label={t('row.install')}
      state={busy ? 'busy' : kept ? 'on' : 'off'}
      onOpen={onOpen}
      onAdd={onOpen}
    />
  )
}
