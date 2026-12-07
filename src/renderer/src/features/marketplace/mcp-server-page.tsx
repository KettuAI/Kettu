import { useState, type FormEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { formatMcpCommand, splitCommand } from '@shared/mcp-command'
import { specInputs, type MarketServer, type McpSpec, type McpValue } from '@shared/marketplace'
import { Button } from '@renderer/components/affect/button'
import { TextField } from '@renderer/components/affect/text-field'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { useHostScope } from '@renderer/stores/host-scope'
import type { McpServerTab } from '@renderer/stores/marketplace'
import { changeServer, disconnectServer, setServerOn } from './actions'
import { KeysDialog, UninstallDialog } from './dialogs'
import {
  useAgentName,
  useConnection,
  useMcpInsight,
  useMcpState,
  useMcpToolChanges,
  useTransportName,
} from './hooks'
import { McpCheckButton, McpSignIn, McpState } from './mcp-library'
import { homeShort, type Listing } from './model'
import { ExternalLink } from './parts'
import { usePluginItemOff } from './plugin-hooks'
import { isPluginItem } from './plugin-model'
import { FromPlugin } from './plugin-ui'
import { RunSettings } from './run-settings'
import { McpCallsTab, McpLogsTab, McpRunning, McpToolsTab, McpWhoGets } from './mcp-server-tabs'

/**
 * 已安装 MCP 5-Tab 详情页的统一页头操作区（listing.tsx 与 community.tsx 共用），
 * 消除两处页头重复按钮，仅保留插件来源标识、可选更新按钮与单一总开关。
 */
export function McpInstalledHeaderActions({
  server,
  extra,
}: {
  server: MarketServer
  extra?: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const fromPlugin = isPluginItem(server.id) || server.source === 'plugin'
  const pluginOff = usePluginItemOff(server.id)
  return (
    <>
      {extra}
      {fromPlugin && <FromPlugin itemId={server.id} />}
      <SettingSwitch
        label={t('listing.switch', { name: server.title })}
        checked={server.on}
        disabled={pluginOff}
        onChange={(on) => void setServerOn(scope, server.id, on)}
      />
    </>
  )
}

export function McpServerPageBody({
  server,
  listing,
  back,
}: {
  server: MarketServer
  listing: Listing
  back(): void
}) {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const check = useMcpState(server)
  const transport = useTransportName(server.spec)
  const agentName = useAgentName()
  const insight = useMcpInsight(server)
  const held = useMcpToolChanges(server.id)?.guard === 'hold'
  const toolCount = insight?.tools?.length ?? (check?.state === 'connected' ? check.tools : null)
  const tabs: readonly McpServerTab[] = [
    'overview',
    'tools',
    'calls',
    ...(server.spec.type === 'stdio' ? (['logs'] as const) : []),
    'settings',
  ]
  const savedTab = useMarketplaceStore((s) => s.mcpServerTab[server.id])
  const activeTab: McpServerTab = savedTab && tabs.includes(savedTab) ? savedTab : 'overview'
  const onTabChange = (next: unknown) => {
    if (typeof next !== 'string' || !tabs.includes(next as McpServerTab)) return
    useMarketplaceStore.setState((s) => ({
      mcpServerTab: { ...s.mcpServerTab, [server.id]: next as McpServerTab },
    }))
  }
  return (
    <>
      {check?.state === 'error' && (
        <div className="k-mcp-error" role="alert">
          <div>
            <McpState server={server} check={check} />
            <p>{t(`mcp.fix.${check.reason}`)}</p>
          </div>
          <McpCheckButton server={server} again />
        </div>
      )}
      <Tabs value={activeTab} onValueChange={onTabChange}>
        <TabsList variant="line" aria-label={t('mcp.serverTabs')}>
          {tabs.map((tab) => (
            <TabsTrigger key={tab} value={tab}>
              {t(`mcp.tabs.${tab}`)}
              {tab === 'tools' && toolCount !== null && <span>{toolCount}</span>}
              {tab === 'tools' && held && (
                <span
                  className="k-mcp-held-dot"
                  role="img"
                  aria-label={t('mcp.page.heldDot')}
                  title={t('mcp.page.heldDot')}
                />
              )}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="overview" className="k-mcp-server-panel">
          <section className="k-mcp-server-card">
            <div className="k-mcp-section-head">
              <h2>{t('mcp.status')}</h2>
              {check?.state === 'needs-sign-in' && <McpSignIn server={server} />}
              <McpCheckButton server={server} pending={check?.state === 'checking'} />
            </div>
            <McpState server={server} check={check} />
            {check?.state === 'connected' && (
              <dl className="k-mcp-timings">
                <div>
                  <dt>{t('mcp.step.start')}</dt>
                  <dd>{t('mcp.elapsed', { ms: check.startMs })}</dd>
                </div>
                <div>
                  <dt>{t('mcp.step.initialize')}</dt>
                  <dd>{t('mcp.elapsed', { ms: check.initializeMs })}</dd>
                </div>
                <div>
                  <dt>{t('mcp.step.tools')}</dt>
                  <dd>{t('mcp.elapsed', { ms: check.toolsMs })}</dd>
                </div>
              </dl>
            )}
          </section>
          {server.spec.type === 'stdio' && <McpRunning server={server} />}
          <McpWhoGets server={server} insight={insight} />
          <section className="k-mcp-server-card">
            <h2>{t('mcp.about')}</h2>
            <dl>
              <dt>{t('listing.facts.source')}</dt>
              <dd>
                {server.importedFrom?.length ? (
                  <ul className="k-mcp-sources">
                    {server.importedFrom.map((source, i) => (
                      <li key={source.path + i}>
                        <span>
                          {source.agentId
                            ? agentName(source.agentId)
                            : (source.app ?? t('mcp.project'))}
                        </span>
                        <code className="k-mkt-mono">{homeShort(source.path)}</code>
                      </li>
                    ))}
                  </ul>
                ) : (
                  t(
                    server.source === 'manual'
                      ? 'listing.manual'
                      : server.source === 'registry'
                        ? 'listing.registry'
                        : server.source === 'plugin'
                          ? 'plugin.from.source'
                          : 'page.title',
                  )
                )}
              </dd>
              <dt>{t('mcp.transport')}</dt>
              <dd>{transport}</dd>
              <dt>{t(server.spec.type === 'stdio' ? 'mcp.command' : 'mcp.address')}</dt>
              <dd className="k-mkt-mono">
                {server.spec.type === 'stdio'
                  ? formatMcpCommand(server.spec.command, server.spec.args)
                  : server.spec.url}
              </dd>
              {listing.version && (
                <>
                  <dt>{t('listing.facts.version')}</dt>
                  <dd>{listing.version}</dd>
                </>
              )}
              {listing.repository && (
                <>
                  <dt>{t('mcp.docs')}</dt>
                  <dd>
                    <ExternalLink href={listing.repository} />
                  </dd>
                </>
              )}
              {listing.website && listing.website !== listing.repository && (
                <>
                  <dt>{t('mcp.website')}</dt>
                  <dd>
                    <ExternalLink href={listing.website} />
                  </dd>
                </>
              )}
            </dl>
          </section>
        </TabsContent>
        <TabsContent value="tools" className="k-mcp-server-panel">
          <McpToolsTab server={server} insight={insight} />
        </TabsContent>
        <TabsContent value="calls" className="k-mcp-server-panel">
          <McpCallsTab server={server} />
        </TabsContent>
        {server.spec.type === 'stdio' && (
          <TabsContent value="logs" className="k-mcp-server-panel">
            <McpLogsTab server={server} />
          </TabsContent>
        )}
        <TabsContent value="settings" className="k-mcp-server-panel">
          <McpServerSettings key={JSON.stringify(server.spec)} server={server} back={back} />
        </TabsContent>
      </Tabs>
    </>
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

function McpServerSettings({ server, back }: { server: MarketServer; back(): void }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const connection = useConnection(server.id)
  const keys = scope.useMarketplaceStore((s) => s.keys?.[server.id])
  const [keysOpen, setKeysOpen] = useState(false)
  const [removeOpen, setRemoveOpen] = useState(false)
  const { spec } = server
  const fromPlugin = isPluginItem(server.id) || server.source === 'plugin'
  const canEditHttp = spec.type === 'http' && server.source === 'manual'
  const initial = spec.type === 'stdio' ? formatMcpCommand(spec.command, spec.args) : spec.url
  const [text, setText] = useState(initial)
  // 手动添加的 HTTP 服务器支持编辑非密钥静态 headers，同时保留原有密钥 input 项。
  const initialStaticHeaders =
    spec.type === 'http'
      ? spec.headers
          .filter((h): h is { name: string; value: string } => !('input' in h))
          .map((h) => ({ name: h.name, value: h.value }))
      : []
  const [headers, setHeaders] = useState<{ name: string; value: string }[]>(initialStaticHeaders)
  const [busy, setBusy] = useState(false)

  let replacement: McpSpec | null = null
  if (spec.type === 'stdio') {
    const words = splitCommand(text)
    if (words?.[0]) replacement = { ...spec, command: words[0], args: words.slice(1) }
  } else if (canEditHttp) {
    const trimmedUrl = text.trim()
    const cleanHeaders = headers
      .map((h) => ({ name: h.name.trim(), value: h.value }))
      .filter((h) => h.name !== '')
    const headersValid = cleanHeaders.every(
      (h) => /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(h.name) && !/[\r\n]/.test(h.value),
    )
    if (isHttpUrl(trimmedUrl) && headersValid) {
      const inputHeaders: McpValue[] = spec.headers.filter((h) => 'input' in h)
      replacement = {
        ...spec,
        url: trimmedUrl,
        headers: [...inputHeaders, ...cleanHeaders],
      }
    }
  } else {
    replacement = spec
  }

  const valid = replacement !== null
  const headersChanged =
    canEditHttp && JSON.stringify(headers) !== JSON.stringify(initialStaticHeaders)
  const changed = text !== initial || headersChanged
  const values = spec.type === 'stdio' ? spec.env : spec.headers

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!valid || !replacement) return
    const next = replacement
    setBusy(true)
    try {
      await changeServer(scope, server.id, (current) => ({
        ...current,
        spec: next,
      }))
      void scope.request('market.checkMcp', { serverId: server.id }).catch(() => {})
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <form className="k-mcp-server-card" onSubmit={(event) => void submit(event)}>
        <TextField
          label={t(spec.type === 'stdio' ? 'mcp.command' : 'mcp.address')}
          value={text}
          onChange={(event) => setText(event.target.value)}
          spellCheck={false}
          readOnly={spec.type === 'http' && !canEditHttp}
        />
        {spec.type === 'http' && (
          <>
            <div className="k-mcp-section-head">
              <span>{t('mcp.signIn')}</span>
              {connection?.state === 'connected' ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void disconnectServer(scope, server)}
                >
                  {t('mcp.signOut')}
                </Button>
              ) : (
                <McpSignIn server={server} />
              )}
            </div>
          </>
        )}
        {canEditHttp ? (
          <div>
            <div className="k-mcp-section-head">
              <h2>{t('mcp.headers')}</h2>
              <Button
                size="sm"
                variant="ghost"
                type="button"
                onClick={() => setHeaders((list) => [...list, { name: '', value: '' }])}
              >
                {t('mcp.addHeader')}
              </Button>
            </div>
            {headers.length > 0 && (
              <ul className="k-mcp-values">
                {headers.map((header, idx) => (
                  <li key={idx}>
                    <input
                      type="text"
                      className="k-mkt-mono"
                      placeholder="Header-Name"
                      value={header.name}
                      onChange={(e) =>
                        setHeaders((list) =>
                          list.map((item, i) =>
                            i === idx ? { ...item, name: e.target.value } : item,
                          ),
                        )
                      }
                    />
                    <input
                      type="text"
                      className="k-mkt-mono"
                      placeholder="Value"
                      value={header.value}
                      onChange={(e) =>
                        setHeaders((list) =>
                          list.map((item, i) =>
                            i === idx ? { ...item, value: e.target.value } : item,
                          ),
                        )
                      }
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      type="button"
                      onClick={() => setHeaders((list) => list.filter((_, i) => i !== idx))}
                    >
                      {t('mcp.removeHeader')}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          values.length > 0 && (
            <div>
              <h2>{t(spec.type === 'stdio' ? 'mcp.environment' : 'mcp.headers')}</h2>
              <ul className="k-mcp-values">
                {values.map((value) => (
                  <li key={value.name}>
                    <code className="k-mkt-mono">{value.name}</code>
                    {'input' in value ? (
                      <>
                        <span>
                          {t(
                            keys?.includes(value.name)
                              ? 'listing.input.set'
                              : 'listing.input.notSet',
                          )}
                        </span>
                        <Button size="sm" variant="ghost" onClick={() => setKeysOpen(true)}>
                          {t('mcp.change')}
                        </Button>
                      </>
                    ) : (
                      <span>
                        <code>{value.value}</code>
                        {value.value.includes('${') && <> · {t('mcp.loginShell')}</>}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )
        )}
        <div className="k-mcp-settings-actions">
          <Button size="sm" type="submit" disabled={!valid || !changed || busy} loading={busy}>
            {t('mcp.save')}
          </Button>
        </div>
      </form>
      <RunSettings server={server} />
      {/* 插件附带的 MCP 禁止单独删除，统一引导前往所属插件主页卸载整套插件 */}
      <section className="k-mcp-server-card k-mcp-remove">
        {fromPlugin ? (
          <div className="k-mcp-section-head">
            <span className="k-mcp-muted">{t('mcp.managedByPlugin')}</span>
            <FromPlugin itemId={server.id} />
          </div>
        ) : (
          <Button size="sm" variant="secondary" onClick={() => setRemoveOpen(true)}>
            {t('mcp.remove')}
          </Button>
        )}
      </section>
      {specInputs(spec).length > 0 && (
        <KeysDialog server={server} open={keysOpen} onOpenChange={setKeysOpen} />
      )}
      {!fromPlugin && (
        <UninstallDialog
          server={server}
          open={removeOpen}
          onOpenChange={setRemoveOpen}
          onUninstalled={back}
        />
      )}
    </>
  )
}
