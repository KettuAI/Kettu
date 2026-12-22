// Hook for reading and writing an agent's auto-compact settings inside the unified Models table.

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { AgentStatus, AutoCompactRow, AutoCompactSettings } from '@shared/agent-host'
import { isSyntheticClaudeGatewayAlias } from '@shared/agents'
import { compactSpec, type CompactSpec } from '@shared/auto-compact'
import { errorMessage } from '@renderer/lib/host'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useHostScope } from '@renderer/stores/host-scope'
import { useAction } from './agent-helpers'

type Read =
  | { state: 'loading' }
  | { state: 'failed'; error: string }
  | { state: 'ready'; settings: AutoCompactSettings }

export interface AutoCompactState {
  read: Read
  settings: AutoCompactSettings | null
  spec: CompactSpec | null
  rows: AutoCompactRow[]
  perModel: boolean
  busy: boolean
  note: string | null
  description: string
  name: string
  write: (model: string | null, value: number | null) => void
}

/** Loads and writes an agent's auto-compact thresholds for the unified Models table. */
export function useAutoCompactState(status: AgentStatus, enabled: boolean): AutoCompactState {
  const { hostId, request } = useHostScope()
  const { t } = useTranslation('settings')
  const [read, setRead] = useState<Read>({ state: 'loading' })
  const [save, busy, saveError] = useAction()
  const harnessSpec = compactSpec(status.harnessId)
  const modelKey = useAgentOptionsStore((s) => {
    if (!enabled || !harnessSpec?.perModel) return ''
    const modelOption = optionsOn(s, hostId)[status.id]?.config.find(
      (o) => o.category === 'model' && o.type === 'select',
    )
    return (modelOption?.choices ?? []).map((choice) => choice.value).join('\0')
  })
  const loadSeq = useRef(0)
  const load = useCallback(() => {
    const seq = ++loadSeq.current
    return request('agents.autoCompact', { agentId: status.id }).then(
      (settings) => {
        if (loadSeq.current === seq) setRead({ state: 'ready', settings })
      },
      (error: unknown) => {
        if (loadSeq.current === seq) setRead({ state: 'failed', error: errorMessage(error) })
      },
    )
  }, [request, status.id])
  useEffect(() => {
    if (!enabled) return
    void load()
    return () => {
      loadSeq.current += 1
    }
  }, [enabled, load, modelKey])

  const claude = status.harnessId === 'claude-code'
  const settings = read.state === 'ready' ? read.settings : null
  const spec: CompactSpec | null = settings
    ? { unit: settings.unit, min: settings.min, max: settings.max }
    : null
  const visibleModels = settings?.models
    ? claude
      ? settings.models.filter((row) => !isSyntheticClaudeGatewayAlias(row.model))
      : settings.models
    : []
  const name = t(claude ? 'agents.claudeSettings.compact.name' : 'agents.autoCompact.name')
  const unit = settings?.unit ?? harnessSpec?.unit ?? (claude ? 'window' : 'trigger')
  const perModel = settings?.models != null
  const description = claude
    ? t('agents.claudeSettings.compact.description')
    : [
        t(`agents.autoCompact.description.${unit}`, { harness: status.harnessName }),
        perModel ? t('agents.autoCompact.perModel') : null,
      ]
        .filter(Boolean)
        .join(' ')
  const note = saveError ?? (read.state === 'failed' ? read.error : null)

  const write = (model: string | null, value: number | null): void =>
    save(async () => {
      await request('agents.setAutoCompact', { agentId: status.id, change: { model, value } })
      await load()
    })

  return {
    read,
    settings,
    spec,
    rows: visibleModels,
    perModel,
    busy,
    note,
    description,
    name,
    write,
  }
}
