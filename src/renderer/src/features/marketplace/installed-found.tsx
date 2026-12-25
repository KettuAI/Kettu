// What the agents on the computer shown have in folders and files of their own: importing one gives
// it to every agent. A skill that would replace one of the same name is compared first.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { homeShort } from '@shared/marketplace-import'
import { useHostScope } from '@renderer/stores/host-scope'
import { useHostAway } from '@renderer/stores/window-host'
import { importExternalSkillAction } from './actions'
import type { AgentImportSummary, ExternalSkillCandidate } from './import-model'
import { AgentsUse, RowList } from './installed-rows'
import {
  LocalSkillPreviewDialog,
  SkillConflictDialog,
  type SkillConflictState,
} from './local-skill-dialog'
import { McpImportDialog } from './mcp-review'
import { MarketButton, Shelf } from './market-ui'
import { opens } from './market-rows'
import { serverSubject, skillSubject } from './tile-art'
import { ItemTile } from './tiles'

export function FoundShelf({
  found,
  only,
  onImportAll,
}: {
  found: AgentImportSummary
  /** Under one kind's filter, that kind alone. */
  only?: 'mcp' | 'skills'
  onImportAll: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const discovery = scope.useMarketplaceStore((s) => s.discovery)
  const [conflict, setConflict] = useState<{ folder: string; state: SkillConflictState } | null>(
    null,
  )
  const [busy, setBusy] = useState<string | null>(null)
  const [previews, setPreviews] = useState<readonly string[]>([])
  const [server, setServer] = useState<string | null>(null)
  const servers = only === 'skills' ? [] : found.mcp
  const skills = only === 'mcp' ? [] : found.skills
  if (servers.length + skills.length === 0) return null

  const importSkill = async (skill: ExternalSkillCandidate) => {
    if (busy) return
    if (skill.installName !== skill.name) {
      // It goes in under another name than the one shown, which the preview says first.
      setPreviews([skill.folder])
      return
    }
    setBusy(skill.key)
    try {
      const result = await importExternalSkillAction(scope, {
        path: skill.folder,
        conflict: 'check',
      })
      if (result?.status === 'conflict') {
        const { existing, incoming } = result
        setConflict({ folder: skill.folder, state: { existing, incoming } })
      }
    } finally {
      setBusy(null)
    }
  }

  const button = (key: string, name: string, run: () => void) => (
    <span className="mkt-row__a">
      <MarketButton
        deed="get"
        busy={busy === key}
        disabled={offline}
        aria-label={t('row.action', { action: t('market.installed.import'), name })}
        onClick={run}
      >
        {busy !== key && t('market.installed.import')}
      </MarketButton>
    </span>
  )

  return (
    <Shelf
      title={t('market.installed.found')}
      note={t('market.installed.foundLine')}
      end={
        <MarketButton deed="get" disabled={offline} onClick={onImportAll}>
          {t('market.installed.importAll')}
        </MarketButton>
      }
    >
      <RowList>
        {servers.map(({ key, row, sourcesLabel }) => {
          const agents = row.sources.flatMap((source) => source.agentId ?? [])
          return (
            <div key={key} className="mkt-row mkt-row--found" {...opens(() => setServer(row.id))}>
              <ItemTile
                subject={serverSubject({
                  id: row.id,
                  name: row.name,
                  spec: row.spec,
                  brand: null,
                })}
              />
              <div>
                <b>{row.name}</b>
                <small>{homeShort(row.sources[0]?.path ?? '') || t('market.one.mcp')}</small>
              </div>
              {agents.length > 0 ? (
                <AgentsUse agents={[...new Set(agents)]} named />
              ) : (
                <span className="mkt-who">
                  <span>{sourcesLabel}</span>
                </span>
              )}
              {button(key, row.name, () => setServer(row.id))}
            </div>
          )
        })}
        {skills.map((skill) => (
          <div
            key={skill.key}
            className="mkt-row mkt-row--found"
            title={skill.description || undefined}
            {...opens(() => void scope.api.showItem(skill.path))}
          >
            <ItemTile subject={skillSubject(skill.name)} />
            <div>
              <b>{skill.name}</b>
              <small>{skill.folderShort}</small>
            </div>
            <AgentsUse agents={skill.agents} named />
            {button(skill.key, skill.name, () => void importSkill(skill))}
          </div>
        ))}
      </RowList>
      <LocalSkillPreviewDialog folders={previews} onClose={() => setPreviews([])} />
      <SkillConflictDialog
        conflict={conflict?.state ?? null}
        onClose={() => setConflict(null)}
        onResolve={async (strategy) => {
          if (!conflict) return
          await importExternalSkillAction(scope, { path: conflict.folder, conflict: strategy })
        }}
      />
      {server && discovery && (
        <McpImportDialog
          discovery={discovery}
          target={server}
          close={() => {
            setServer(null)
            void scope.useMarketplaceStore.getState().loadDiscovery()
          }}
        />
      )}
    </Shelf>
  )
}
