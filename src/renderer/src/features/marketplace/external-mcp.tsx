// How other apps on this computer reach Kettu's own tools: the bridge command to copy, and a local
// HTTP endpoint with its port and its token, which is off until the user turns it on.

import { useState } from 'react'
import {
  CommandLineIcon,
  InternetIcon,
  Key01Icon,
  Link04Icon,
  Share01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  EXTERNAL_MCP_PORT_MAX,
  EXTERNAL_MCP_PORT_MIN,
  resolveExternalMcpSettings,
  type ExternalMcpSettings,
  type ExternalMcpStatus,
} from '@shared/external-mcp'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { copyOrTell } from '@renderer/lib/clipboard'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import {
  DialogPart,
  GlyphTile,
  MarketDialog,
  MarketDialogBody,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton, Tray, TrayLine } from './market-ui'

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

export function ExternalMcpDialog({
  status,
  open,
  onOpenChange,
}: {
  status?: ExternalMcpStatus
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation('marketplace')
  return (
    <MarketDialog open={open} onOpenChange={onOpenChange} width="wide" surface="secret-entry">
      <MarketDialogHead
        tile={<GlyphTile icon={Share01Icon} />}
        title={t('builtinPage.connectionDetailsTitle')}
        line={
          status &&
          `${t('builtin.external.exposedTools', { count: status.toolCount })} · ${t(
            'builtin.external.activeConnections',
            { count: status.activeConnections },
          )}`
        }
      />
      <MarketDialogBody>
        <ExternalMcpWays status={status} />
      </MarketDialogBody>
    </MarketDialog>
  )
}

function ExternalMcpWays({ status }: { status?: ExternalMcpStatus }) {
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

  const savedPort = config.port === 0 ? '' : String(config.port)
  const port = portDraft ?? savedPort
  const portChanged = port.trim() !== savedPort

  const applyPatch = async (patch: Partial<ExternalMcpSettings>): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await useSettingsStore.getState().update({ mcp: { kettu: { external: patch } } })
      await load()
      // The host binds the port a moment after the setting is saved.
      window.setTimeout(() => void load(), 250)
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setBusy(false)
    }
  }

  const savePort = async (): Promise<void> => {
    const typed = port.trim()
    const next = typed === '' ? 0 : Number(typed)
    const fits =
      next === 0 ||
      (/^\d+$/.test(typed) && next >= EXTERNAL_MCP_PORT_MIN && next <= EXTERNAL_MCP_PORT_MAX)
    if (!fits) {
      setError(
        t('builtin.external.portInvalid', {
          min: EXTERNAL_MCP_PORT_MIN,
          max: EXTERNAL_MCP_PORT_MAX,
        }),
      )
      return
    }
    await applyPatch({ port: next })
    setPortDraft(null)
  }

  const rotate = async (): Promise<void> => {
    setRotating(true)
    setError(null)
    try {
      await rotateExternalToken()
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setRotating(false)
    }
  }

  const copy = (key: string, text: string, label: string) => (
    <MarketButton
      onClick={() =>
        void copyOrTell(text, () => {
          setCopied(key)
          window.setTimeout(() => setCopied((last) => (last === key ? null : last)), 1800)
        })
      }
    >
      {copied === key ? t('builtin.external.copied') : label}
    </MarketButton>
  )

  const command = status?.bridgeCommand ?? 'kettu'
  const args = status?.bridgeArgs ?? ['mcp', 'connect', 'kettu']
  const line = [command, ...args].map(shellQuote).join(' ')
  const url = status?.httpUrl ?? null
  const token = status?.httpToken ?? null

  return (
    <>
      <DialogPart label={t('builtin.external.stdioTitle')}>
        <Tray>
          <TrayLine
            icon={CommandLineIcon}
            title={<code data-selectable="">{line}</code>}
            line={t('builtin.external.stdioDesc')}
          >
            {copy('command', line, t('builtin.external.copyCommand'))}
            {copy('json', buildStdioConfigJson(command, args), t('builtin.external.copyJson'))}
          </TrayLine>
        </Tray>
      </DialogPart>
      <DialogPart label={t('builtin.external.httpTitle')}>
        <Tray>
          <TrayLine
            icon={InternetIcon}
            title={t('builtin.external.httpTitle')}
            line={status?.httpError ?? t('builtin.external.httpDesc')}
          >
            <SettingSwitch
              label={t('builtin.external.httpTitle')}
              checked={config.httpEnabled}
              disabled={busy}
              onChange={(next) => void applyPatch({ httpEnabled: next })}
            />
          </TrayLine>
          {config.httpEnabled && (
            <TrayLine icon={Link04Icon} title={t('builtin.external.portLabel')}>
              <span className="mkt-in mkt-in--port">
                <input
                  type="text"
                  inputMode="numeric"
                  value={port}
                  aria-label={t('builtin.external.portLabel')}
                  placeholder={t('builtin.external.portAuto')}
                  disabled={busy}
                  onChange={(event) => setPortDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && portChanged) void savePort()
                  }}
                />
              </span>
              <MarketButton disabled={busy || !portChanged} onClick={() => void savePort()}>
                {t('builtin.external.savePort')}
              </MarketButton>
            </TrayLine>
          )}
          {config.httpEnabled && url && (
            <TrayLine
              icon={InternetIcon}
              title={t('builtin.external.endpointLabel')}
              line={<code data-selectable="">{url}</code>}
            >
              {token &&
                copy(
                  'http-json',
                  buildHttpConfigJson(url, token),
                  t('builtin.external.copyHttpJson'),
                )}
              {copy('url', url, t('builtin.external.copy'))}
            </TrayLine>
          )}
          {config.httpEnabled && token && (
            <TrayLine
              icon={Key01Icon}
              title={t('builtin.external.tokenLabel')}
              line={<code data-selectable="">{showToken ? token : maskToken(token)}</code>}
            >
              <MarketButton
                look="quiet"
                busy={rotating}
                disabled={busy}
                onClick={() => void rotate()}
              >
                {t('builtin.external.rotateToken')}
              </MarketButton>
              <MarketButton look="quiet" onClick={() => setShowToken(!showToken)}>
                {t(showToken ? 'builtin.external.hideToken' : 'builtin.external.showToken')}
              </MarketButton>
              {copy('token', token, t('builtin.external.copy'))}
            </TrayLine>
          )}
        </Tray>
      </DialogPart>
      {error && (
        <p className="mkt-note mkt-note--bad" role="alert">
          {error}
        </p>
      )}
      <p className="mkt-note">{t('builtin.external.boundaryNote')}</p>
    </>
  )
}
