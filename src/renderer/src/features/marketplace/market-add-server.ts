// An MCP server the user writes in by hand: its address or the command that starts it, a name for
// it, and a key. The host reads what was typed, as it does a pasted configuration.

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { MARKET_NAME } from '@shared/marketplace'
import type { McpDiscoveryRow } from '@shared/mcp-discovery'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { giveToBot } from './for-bot'

/** What the host says of anything it cannot read; the app has a clearer line of its own. */
const UNREADABLE = 'Enter a URL, a command, or an MCP configuration.'
const SETTLE_MS = 200

type Read = { text: string; rows: McpDiscoveryRow[] } | { text: string; problem: string }

/** The configuration that is `row` with a name and a key of the user's. */
function configured(row: McpDiscoveryRow, name: string, key: string): string {
  const { spec } = row
  if (spec.type === 'http') {
    return JSON.stringify({
      mcpServers: {
        [name]: {
          type: spec.transport === 'sse' ? 'sse' : 'http',
          url: spec.url,
          headers: { Authorization: `Bearer ${key}` },
        },
      },
    })
  }
  const at = key.indexOf('=')
  return JSON.stringify({
    mcpServers: {
      [name]: {
        command: spec.command,
        args: spec.args,
        env: { [key.slice(0, at).trim()]: key.slice(at + 1).trim() },
      },
    },
  })
}

export function useServerForm({
  onAdded,
  onReview,
}: {
  onAdded: () => void
  /** Several servers at once are looked through one by one. */
  onReview: (text: string) => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [address, setAddress] = useState('')
  const [name, setName] = useState('')
  const [key, setKey] = useState('')
  const [read, setRead] = useState<Read | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const kept = scope.useSettingsStore((s) => s.settings.marketplace.mcp)
  const text = address.trim()

  const look = async (): Promise<Read> => {
    try {
      return { text, rows: await scope.request('market.previewMcp', { text }) }
    } catch (error) {
      const said = errorMessage(error).trim()
      return { text, problem: said && said !== UNREADABLE ? said : t('mcp.badInput') }
    }
  }
  const latest = useRef(look)
  useEffect(() => {
    latest.current = look
  })
  useEffect(() => {
    if (!text) return
    let live = true
    const timer = window.setTimeout(() => {
      void latest.current().then((next) => {
        if (live) setRead(next)
      })
    }, SETTLE_MS)
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [text])

  const now = text !== '' && read?.text === text ? read : null
  const row = now && 'rows' in now && now.rows.length === 1 ? now.rows[0]! : null
  const command = row?.spec.type === 'stdio'
  const ownKey = (row?.sources[0]?.keys.length ?? 0) > 0
  const called = name.trim() || row?.name || ''
  const nameError = !called
    ? null
    : !MARKET_NAME.test(called)
      ? t('market.add.badName')
      : called === 'kettu' || kept.some((server) => server.name === called)
        ? t('mcp.renameConflict')
        : null
  const keyError =
    command && !ownKey && key.trim() && !/^\s*[A-Za-z_]\w*\s*=\s*\S/.test(key)
      ? t('market.add.badKey')
      : null

  const add = async (): Promise<void> => {
    if (busy || !text) return
    setBusy(true)
    setFailed(null)
    try {
      // Read again, since the host adds from what it read last.
      const fresh = await look()
      setRead(fresh)
      if (!('rows' in fresh)) return
      const [only] = fresh.rows
      if (!only || fresh.rows.length > 1) {
        onReview(text)
        return
      }
      const chosen = name.trim() || only.name
      if (nameError || keyError || !MARKET_NAME.test(chosen)) return
      const secret = only.sources[0]?.keys.length ? '' : key.trim()
      const [final] = secret
        ? await scope.request('market.previewMcp', { text: configured(only, chosen, secret) })
        : [only]
      const agents = scope.forBot ? [] : ('all' as const)
      const ids = await scope.request('market.addMcp', {
        choices: [{ id: final!.id, name: chosen, agents }],
      })
      await giveToBot(
        scope,
        ids.map((id) => ({ kind: 'mcp', id, name: chosen, source: 'manual' })),
      )
      toast(t('market.add.added', { name: chosen }), undefined, { tone: 'success' })
      onAdded()
    } catch (error) {
      setFailed(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  return {
    address: {
      value: address,
      error: now && 'problem' in now ? now.problem : null,
      set: setAddress,
    },
    name: { value: name, error: nameError, found: row?.name ?? '', set: setName },
    key: { value: key, error: keyError, command, own: ownKey, set: setKey },
    busy,
    failed,
    add,
  }
}
