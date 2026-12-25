// What can be set about a server that is here: its command or address, how Kettu runs it, and
// whether agents started in a terminal use Kettu's copy of it.

import { useEffect, useState, type FormEvent } from 'react'
import { CommandLineIcon, Delete02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentId } from '@shared/agents'
import { formatMcpCommand, splitCommand } from '@shared/mcp-command'
import { submitMcpServerEndpoint } from '@shared/mcp-server-edit'
import type { MarketServer, McpSpec, McpValue } from '@shared/marketplace'
import { MCP_TERMINAL_APPS, terminalApp } from '@shared/mcp-terminal'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { useHostScope } from '@renderer/stores/host-scope'
import { changeServer } from './actions'
import { useAgentName } from './hooks'
import { nameList } from './installed-parts'
import { MarketButton, MarketIconButton, Shelf, Tray, TrayLine } from './market-ui'
import { TerminalManageDialog } from './mcp-terminal'
import { RunSettings } from './run-settings'
import { ValueField } from './value-field'

export function ServerSettings({ server }: { server: MarketServer }) {
  return (
    <div className="mkt-inside mkt-list">
      <EndpointForm key={JSON.stringify(server.spec)} server={server} />
      <RunSettings server={server} />
      <TerminalShelf server={server} />
    </div>
  )
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value.trim())
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

interface Header {
  name: string
  value: string
}

/** The command of a local server, and the address of one the user added; others show theirs. */
function EndpointForm({ server }: { server: MarketServer }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { spec } = server
  const local = spec.type === 'stdio'
  const own = spec.type === 'http' && server.source === 'manual'
  const initial = local ? formatMcpCommand(spec.command, spec.args) : spec.url
  const [text, setText] = useState(initial)
  const plain: Header[] =
    spec.type === 'http'
      ? spec.headers.filter((header): header is Header => !('input' in header))
      : []
  const [headers, setHeaders] = useState<Header[]>(() =>
    plain.map(({ name, value }) => ({ name, value })),
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  let next: McpSpec | null = null
  if (spec.type === 'stdio') {
    const words = splitCommand(text)
    if (words?.[0]) next = { ...spec, command: words[0], args: words.slice(1) }
  } else if (own) {
    const clean = headers
      .map((header) => ({ name: header.name.trim(), value: header.value }))
      .filter((header) => header.name !== '')
    const valid = clean.every(
      (header) =>
        /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(header.name) && !/[\r\n]/.test(header.value),
    )
    if (isHttpUrl(text) && valid) {
      const secrets: McpValue[] = spec.headers.filter((header) => 'input' in header)
      next = { ...spec, url: text.trim(), headers: [...secrets, ...clean] }
    }
  }
  const changed =
    text !== initial ||
    (own &&
      JSON.stringify(headers) !== JSON.stringify(plain.map(({ name, value }) => ({ name, value }))))

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!next || busy) return
    const replacement = next
    setBusy(true)
    try {
      await submitMcpServerEndpoint({
        persist: () =>
          changeServer(scope, server.id, (current) => ({ ...current, spec: replacement })),
        onCheck: () => {
          void scope.request('market.checkMcp', { serverId: server.id }).catch(() => {})
        },
        onSaved: () => {
          toast(t('mcp.save'), undefined, { tone: 'success' })
        },
        onError: setError,
        formatFailure: (message) => t('toast.changeFailed', { name: server.title, error: message }),
        missingError: t('toast.changeFailed', {
          name: server.title,
          error: t('listing.missingText'),
        }),
      })
    } finally {
      setBusy(false)
    }
  }
  const setHeader = (at: number, change: Partial<Header>) => {
    setHeaders((list) => list.map((header, i) => (i === at ? { ...header, ...change } : header)))
    setError(null)
  }

  return (
    <Shelf title={t(local ? 'mcp.command' : 'mcp.address')}>
      <form className="mkt-form" onSubmit={(event) => void submit(event)}>
        <ValueField
          label={null}
          aria-label={t(local ? 'mcp.command' : 'mcp.address')}
          value={text}
          readOnly={!local && !own}
          error={error}
          onChange={(event) => {
            setText(event.target.value)
            setError(null)
          }}
        />
        {own && (
          <div className="mkt-fields">
            {headers.length > 0 && <div className="mkt-box__label">{t('mcp.headers')}</div>}
            {headers.map((header, i) => (
              <div key={i} className="mkt-f mkt-form__pair">
                <label className="mkt-in">
                  <input
                    type="text"
                    spellCheck={false}
                    placeholder={t('mcp.headerNamePlaceholder')}
                    aria-label={t('mcp.headerNamePlaceholder')}
                    value={header.name}
                    onChange={(event) => setHeader(i, { name: event.target.value })}
                  />
                </label>
                <label className="mkt-in">
                  <input
                    type="text"
                    spellCheck={false}
                    placeholder={t('mcp.headerValuePlaceholder')}
                    aria-label={t('mcp.headerValuePlaceholder')}
                    value={header.value}
                    onChange={(event) => setHeader(i, { value: event.target.value })}
                  />
                </label>
                <MarketIconButton
                  icon={Delete02Icon}
                  size={15}
                  label={t('mcp.removeHeader')}
                  onClick={() => {
                    setHeaders((list) => list.filter((_, other) => other !== i))
                    setError(null)
                  }}
                />
              </div>
            ))}
            <button
              type="button"
              className="mkt-act"
              onClick={() => setHeaders((list) => [...list, { name: '', value: '' }])}
            >
              {t('mcp.addHeader')}
            </button>
          </div>
        )}
        {(local || own) && changed && (
          <MarketButton look="main" type="submit" busy={busy} disabled={!next}>
            {t('mcp.save')}
          </MarketButton>
        )}
      </form>
    </Shelf>
  )
}

/** Whether agents and apps the user starts in a terminal get this server from Kettu too. */
function TerminalShelf({ server }: { server: MarketServer }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const agentName = useAgentName()
  const rows = scope.useMarketplaceStore((s) => s.terminal)
  const load = scope.useMarketplaceStore((s) => s.loadTerminal)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    void load()
  }, [load])
  const names = [
    ...new Set(
      (rows ?? [])
        .filter((row) => row.on)
        .map((row) => {
          const app = terminalApp(row.target)
          return app ? MCP_TERMINAL_APPS[app] : agentName(row.target as AgentId)
        }),
    ),
  ]
  const set = async (on: boolean) => {
    // Nothing in a terminal uses Kettu's servers yet, so turning it on starts there.
    if (names.length === 0) {
      if (server.terminal === false) {
        const change = await changeServer(scope, server.id, (current) => ({
          ...current,
          terminal: true,
        }))
        if (!change.ok) return
      }
      setOpen(true)
      return
    }
    await changeServer(scope, server.id, (current) => ({ ...current, terminal: on }))
  }
  return (
    <Shelf title={t('market.item.terminal')}>
      <Tray>
        <TrayLine
          icon={CommandLineIcon}
          title={t('redesign.mcpPage.alsoInTerminal')}
          line={
            names.length > 0
              ? t('redesign.mcpPage.alsoInTerminalActive', {
                  agents: nameList(names),
                })
              : t('redesign.mcpPage.alsoInTerminalSetup')
          }
        >
          <MarketButton look="quiet" onClick={() => setOpen(true)}>
            {t('redesign.mcpPage.manageTerminals')}
          </MarketButton>
          <SettingSwitch
            label={t('redesign.mcpPage.alsoInTerminal')}
            checked={names.length > 0 && server.terminal !== false}
            onChange={(on) => void set(on)}
          />
        </TrayLine>
      </Tray>
      <TerminalManageDialog open={open} onOpenChange={setOpen} />
    </Shelf>
  )
}
