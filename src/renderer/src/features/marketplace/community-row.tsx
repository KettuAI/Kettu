// Community Marketplace row component, split from community.tsx so the directory avoids loading detail views eagerly.

import { useTranslation } from 'react-i18next'
import {
  communityDescription,
  communityName,
  kettuId,
  type CommunityItem,
} from '@shared/market-community'
import type { PublishKind } from '@shared/market-publish'
import { useHostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { useBusy, useInstallsLabel, useKept, useKeptSkill } from './hooks'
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
import { getSkill, listingSkillGet } from './skill-get'
import { useListingWorkflow } from './workflow-actions'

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
      end={<CommunityAction item={item} name={name} onOpen={open} />}
    />
  )
}

function CommunityAction({
  item,
  name,
  onOpen,
}: {
  item: CommunityItem
  name: string
  onOpen: () => void
}) {
  if (item.kind === 'skill') return <SkillAction item={item} name={name} onOpen={onOpen} />
  if (item.kind === 'workflow') return <WorkflowAction item={item} name={name} onOpen={onOpen} />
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
  const scope = useHostScope()
  const id = kettuId(item.id)
  const kept = useKeptSkill(id)
  const busy = useBusy(busyKey('skill', id))
  return (
    <AddControl
      name={name}
      label={t('get.verb.install')}
      state={busy ? 'busy' : kept ? 'on' : 'off'}
      onOpen={onOpen}
      onAdd={() => void getSkill(scope, listingSkillGet(item))}
    />
  )
}

function WorkflowAction({
  item,
  name,
  onOpen,
}: {
  item: CommunityItem
  name: string
  onOpen: () => void
}) {
  const { t } = useTranslation('marketplace')
  const added = useListingWorkflow(item.id)
  const busy = useBusy(busyKey('community', item.id))
  // A workflow is never added from a row: its page shows the flow first, then asks to approve.
  return (
    <AddControl
      name={name}
      label={t('get.verb.view')}
      state={busy ? 'busy' : added ? 'on' : 'off'}
      onOpen={onOpen}
      onAdd={onOpen}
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
      label={t('get.verb.install')}
      state={busy ? 'busy' : kept ? 'on' : 'off'}
      onOpen={onOpen}
      onAdd={onOpen}
    />
  )
}
