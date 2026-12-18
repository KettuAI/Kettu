// 内置 Kettu MCP 详情页中的「开放给外部智能体」配置区块：
// 提供总开关、stdio 桥接配置复制，以及可选固定/自动端口的本地 Streamable HTTP 端点与令牌轮换。

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  EXTERNAL_MCP_PORT_MAX,
  EXTERNAL_MCP_PORT_MIN,
  resolveExternalMcpSettings,
  type ExternalMcpSettings,
  type ExternalMcpStatus,
} from '@shared/external-mcp'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'

function shellQuote(arg: string): string {
  return /[\s"'\\]/.test(arg) ? JSON.stringify(arg) : arg
}

function buildStdioConfigJson(command: string, args: readonly string[]): string {
  return JSON.stringify(
    {
      mcpServers: {
        kettu: {
          command,
          args,
        },
      },
    },
    null,
    2,
  )
}

function buildHttpConfigJson(url: string, token: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        kettu: {
          type: 'http',
          url,
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      },
    },
    null,
    2,
  )
}

function maskToken(token: string): string {
  if (token.length <= 16) return '••••••••••••••••'
  return `${token.slice(0, 12)}••••••••••••${token.slice(-4)}`
}

export function ExternalMcpSection({
  status,
  embedded = false,
}: {
  status?: ExternalMcpStatus
  embedded?: boolean
}) {
  const { t } = useTranslation('marketplace')
  const { useSettingsStore, useMcpStore } = useHostScope()
  const externalSetting = useSettingsStore((s) => s.settings.mcp.kettu.external)
  const config = resolveExternalMcpSettings(externalSetting)
  const load = useMcpStore((s) => s.load)
  const rotateExternalToken = useMcpStore((s) => s.rotateExternalToken)

  const [busy, setBusy] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [portDraft, setPortDraft] = useState<string | null>(null)
  const [showToken, setShowToken] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)

  const savedPortText = config.port === 0 ? '' : String(config.port)
  const portInput = portDraft ?? savedPortText

  const copyText = (key: string, value: string): void => {
    void navigator.clipboard?.writeText(value).then(
      () => {
        setCopied(key)
        window.setTimeout(() => setCopied((prev) => (prev === key ? null : prev)), 1800)
      },
      () => undefined,
    )
  }

  const applyPatch = async (patch: Partial<ExternalMcpSettings>): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await useSettingsStore.getState().update({ mcp: { kettu: { external: patch } } })
      await load()
      // 兜底刷新一次，确保主进程异步转发设置到 agent-host 并完成端口重绑后界面立刻同步。
      window.setTimeout(() => void load(), 250)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const savePort = async (): Promise<void> => {
    const trimmed = portInput.trim()
    if (trimmed === '' || trimmed === '0') {
      await applyPatch({ port: 0 })
      setPortDraft(null)
      return
    }
    if (!/^\d+$/.test(trimmed)) {
      setError(
        t('builtin.external.portInvalid', {
          min: EXTERNAL_MCP_PORT_MIN,
          max: EXTERNAL_MCP_PORT_MAX,
        }),
      )
      return
    }
    const parsed = Number(trimmed)
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < EXTERNAL_MCP_PORT_MIN ||
      parsed > EXTERNAL_MCP_PORT_MAX
    ) {
      setError(
        t('builtin.external.portInvalid', {
          min: EXTERNAL_MCP_PORT_MIN,
          max: EXTERNAL_MCP_PORT_MAX,
        }),
      )
      return
    }
    await applyPatch({ port: parsed })
    setPortDraft(null)
  }

  const handleRotate = async (): Promise<void> => {
    setRotating(true)
    setError(null)
    try {
      await rotateExternalToken()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setRotating(false)
    }
  }

  const enabled = config.enabled
  const httpEnabled = config.httpEnabled
  const bridgeCommand = status?.bridgeCommand ?? 'kettu'
  const bridgeArgs = status?.bridgeArgs ?? ['mcp', 'connect', 'kettu']
  const bridgeLine = [shellQuote(bridgeCommand), ...bridgeArgs.map(shellQuote)].join(' ')
  const stdioJson = buildStdioConfigJson(bridgeCommand, bridgeArgs)
  const httpUrl = status?.httpUrl ?? null
  const httpToken = status?.httpToken ?? null
  const httpJson = httpUrl && httpToken ? buildHttpConfigJson(httpUrl, httpToken) : null
  const portDirty = portInput.trim() !== savedPortText

  const body = (
    <div className={embedded ? 'k-ext-mcp__card k-ext-mcp__card--embedded' : 'k-ext-mcp__card'}>
      {!embedded && (
        <div className="k-ext-mcp__head">
          <div className="k-ext-mcp__head-text">
            <b>{t('builtin.external.enableTitle')}</b>
            <small>{t('builtin.external.enableDesc')}</small>
          </div>
          <SettingSwitch
            label={t('builtin.external.enableTitle')}
            checked={enabled}
            disabled={busy}
            onChange={(next) => void applyPatch({ enabled: next })}
          />
        </div>
      )}

      {error && (
        <p role="alert" className="k-mkt-error k-ext-mcp__error">
          {error}
        </p>
      )}

      {enabled && (
          <div className="k-ext-mcp__body">
            {status && (
              <div className="k-ext-mcp__meta">
                <span>{t('builtin.external.exposedTools', { count: status.toolCount })}</span>
                <span>·</span>
                <span>
                  {t('builtin.external.activeConnections', { count: status.activeConnections })}
                </span>
              </div>
            )}

            <div className="k-ext-mcp__block">
              <div className="k-ext-mcp__block-head">
                <div>
                  <b>{t('builtin.external.stdioTitle')}</b>
                  <small>{t('builtin.external.stdioDesc')}</small>
                </div>
                <div className="k-ext-mcp__actions">
                  <button
                    type="button"
                    className="k-ext-mcp__btn"
                    onClick={() => copyText('stdio-cmd', bridgeLine)}
                  >
                    {copied === 'stdio-cmd'
                      ? t('builtin.external.copied')
                      : t('builtin.external.copyCommand')}
                  </button>
                  <button
                    type="button"
                    className="k-ext-mcp__btn"
                    onClick={() => copyText('stdio-json', stdioJson)}
                  >
                    {copied === 'stdio-json'
                      ? t('builtin.external.copied')
                      : t('builtin.external.copyJson')}
                  </button>
                </div>
              </div>
              <code className="k-ext-mcp__code k-mkt-mono" data-selectable="">
                {bridgeLine}
              </code>
            </div>

            <div className="k-ext-mcp__block">
              <div className="k-ext-mcp__block-head">
                <div>
                  <b>{t('builtin.external.httpTitle')}</b>
                  <small>{t('builtin.external.httpDesc')}</small>
                </div>
                <SettingSwitch
                  label={t('builtin.external.httpTitle')}
                  checked={httpEnabled}
                  disabled={busy}
                  onChange={(next) => void applyPatch({ httpEnabled: next })}
                />
              </div>

              {httpEnabled && (
                <div className="k-ext-mcp__http">
                  <div className="k-ext-mcp__port-row">
                    <label htmlFor="k-ext-mcp-port">{t('builtin.external.portLabel')}</label>
                    <input
                      id="k-ext-mcp-port"
                      type="text"
                      inputMode="numeric"
                      className="k-ext-mcp__input k-mkt-mono"
                      value={portInput}
                      placeholder={t('builtin.external.portAuto')}
                      disabled={busy}
                      onChange={(e) => setPortDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && portDirty) void savePort()
                      }}
                    />
                    <button
                      type="button"
                      className="k-ext-mcp__btn"
                      disabled={busy || !portDirty}
                      onClick={() => void savePort()}
                    >
                      {t('builtin.external.savePort')}
                    </button>
                  </div>

                  {status?.httpError && (
                    <p role="alert" className="k-mkt-error k-ext-mcp__error">
                      {status.httpError}
                    </p>
                  )}

                  {httpUrl && (
                    <div className="k-ext-mcp__kv">
                      <span>{t('builtin.external.endpointLabel')}</span>
                      <code className="k-mkt-mono" data-selectable="">
                        {httpUrl}
                      </code>
                      <button
                        type="button"
                        className="k-ext-mcp__btn"
                        onClick={() => copyText('http-url', httpUrl)}
                      >
                        {copied === 'http-url'
                          ? t('builtin.external.copied')
                          : t('builtin.external.copy')}
                      </button>
                    </div>
                  )}

                  {httpToken && (
                    <div className="k-ext-mcp__kv">
                      <span>{t('builtin.external.tokenLabel')}</span>
                      <code className="k-mkt-mono" data-selectable="">
                        {showToken ? httpToken : maskToken(httpToken)}
                      </code>
                      <div className="k-ext-mcp__actions">
                        <button
                          type="button"
                          className="k-ext-mcp__btn"
                          onClick={() => setShowToken((prev) => !prev)}
                        >
                          {showToken
                            ? t('builtin.external.hideToken')
                            : t('builtin.external.showToken')}
                        </button>
                        <button
                          type="button"
                          className="k-ext-mcp__btn"
                          onClick={() => copyText('http-token', httpToken)}
                        >
                          {copied === 'http-token'
                            ? t('builtin.external.copied')
                            : t('builtin.external.copy')}
                        </button>
                        <button
                          type="button"
                          className="k-ext-mcp__btn"
                          disabled={rotating || busy}
                          onClick={() => void handleRotate()}
                        >
                          {rotating
                            ? t('builtin.external.rotating')
                            : t('builtin.external.rotateToken')}
                        </button>
                      </div>
                    </div>
                  )}

                  {httpJson && (
                    <div className="k-ext-mcp__http-footer">
                      <button
                        type="button"
                        className="k-ext-mcp__btn"
                        onClick={() => copyText('http-json', httpJson)}
                      >
                        {copied === 'http-json'
                          ? t('builtin.external.copied')
                          : t('builtin.external.copyHttpJson')}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

          <p className="k-ext-mcp__note">{t('builtin.external.boundaryNote')}</p>
        </div>
      )}
    </div>
  )

  if (embedded) return body

  return (
    <section className="k-ext-mcp">
      <h3>{t('builtin.external.title')}</h3>
      {body}
    </section>
  )
}
