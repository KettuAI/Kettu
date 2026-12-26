import { useEffect, useState, type ReactNode } from 'react'
import {
  ArrowDown01Icon,
  File01Icon,
  Key01Icon,
  MoreHorizontalIcon,
  Alert02Icon,
  Clock01Icon,
  ComputerIcon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { AgentId } from '@shared/agents'
import {
  formatMcpTerminalError,
  MCP_TERMINAL_APPS,
  terminalApp,
  type McpTerminalApp,
  type McpTerminalBackup,
  type McpTerminalChoice,
  type McpTerminalDrift,
  type McpTerminalOffPlan,
  type McpTerminalPlan,
  type McpTerminalRow,
  type McpTerminalTarget,
} from '@shared/mcp-terminal'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { SiteIconImage } from '@renderer/components/site-icon-image'
import { toast } from '@renderer/components/ui/toast'
import { Diff } from '@renderer/features/session/markdown'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { mediumAgo } from '@renderer/lib/format'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { loadSiteIcons, requestSiteIcon, useSiteIcon } from '@renderer/stores/site-icons'
import { useAgentName } from './hooks'
import { DialogPart, MarketDialogBody, MarketDialogError, MarketDialogFoot } from './market-dialog'
import { MarketButton, MarketRing, Tray, TrayChoice, TrayLine } from './market-ui'
import { McpConfirmation } from './mcp-confirmation'
import { homeShort } from './model'

// The agent page in Settings shows the same row and dialogs without the Marketplace page.
import './market-styles'

type Dialog = 'on' | 'off' | 'drift' | 'backups' | null

/** Whether Kettu opens at login on this computer, where the host is this app's own. */
function useLoginState(): { local: boolean; on: boolean } {
  const { hostId, useSettingsStore } = useHostScope()
  const on = useSettingsStore((s) => s.settings.general.openAtLogin)
  return { local: !isWeb && hostId === null, on }
}

function fileReason(
  t: TFunction<'marketplace'>,
  error: NonNullable<McpTerminalRow['error']>,
): string {
  return error === 'invalid-json' ? t('mcpTerminal.invalidJson') : t(`mcp.files.${error}`)
}

/** The strings an app says in its own words, since it runs in no terminal. */
type AppWording =
  | 'switch'
  | 'onTitle'
  | 'turnedOn'
  | 'offTitle'
  | 'turnedOff'
  | 'goesWithout'
  | 'leaveOutHint'
  | 'noServers'
  | 'restartNote'

/** A target's name, and the strings that differ for an agent and an app. */
function useWording(): {
  nameOf(target: McpTerminalTarget): string
  say(key: AppWording, target: McpTerminalTarget, values: { agent?: string }): string
} {
  const { t } = useTranslation('marketplace')
  const agentName = useAgentName()
  return {
    nameOf: (target) => {
      const app = terminalApp(target)
      return app ? MCP_TERMINAL_APPS[app] : agentName(target as AgentId)
    },
    say: (key, target, values) => {
      const app = terminalApp(target)
      if (!app) return t(`mcpTerminal.${key}`, values)
      return key === 'restartNote'
        ? t(`mcpTerminal.app.restartNote.${app}`)
        : t(`mcpTerminal.app.${key}`, values)
    },
  }
}

/** The site whose icon an app shows, for apps with no mark of their own here. */
const APP_SITES: Partial<Record<McpTerminalApp, string>> = {
  vscode: 'https://code.visualstudio.com',
  windsurf: 'https://windsurf.com',
  devin: 'https://devin.ai',
  zed: 'https://zed.dev',
}

const APP_MARKS: Partial<Record<McpTerminalApp, AgentId>> = {
  'claude-desktop': 'claude-code',
  cursor: 'cursor',
}

/** An agent's mark, or an app's: Claude's and Cursor's own, else its site's icon. */
function TargetIcon({ target }: { target: McpTerminalTarget }) {
  const { hostId } = useHostScope()
  const app = terminalApp(target)
  const mark = app ? APP_MARKS[app] : (target as AgentId)
  const site = app ? (APP_SITES[app] ?? null) : null
  const icon = useSiteIcon(site ?? '')
  useEffect(() => {
    if (!site || icon) return
    loadSiteIcons()
    requestSiteIcon(site)
  }, [site, icon])
  return (
    <span className="mkt-app">
      {mark ? (
        <AgentMark agent={mark} size={20} hostId={hostId} dot={null} />
      ) : icon ? (
        <SiteIconImage src={icon} />
      ) : (
        <Icon icon={ComputerIcon} size={19} />
      )}
    </span>
  )
}

const TRANSLATED_PORT_ERROR_CODES = new Set([
  'window_revoked',
  'host_restarted',
  'host_offline',
  'timeout',
  'terminal_not_allowed',
])

function failed(error: unknown): string {
  const code = errorCode(error)
  if (code && TRANSLATED_PORT_ERROR_CODES.has(code)) {
    return formatMcpTerminalError(errorMessage(error))
  }
  const formatted = formatMcpTerminalError(error)
  return formatMcpTerminalError(errorMessage(formatted), formatted)
}

/** Each agent's terminal row, read once it is shown and again as the host says files changed. */
function useTerminalRows(): {
  rows: McpTerminalRow[] | null
  error: boolean
  reload(): void
} {
  const { useMarketplaceStore } = useHostScope()
  const rows = useMarketplaceStore((s) => s.terminal)
  const error = useMarketplaceStore((s) => s.terminalError)
  const load = useMarketplaceStore((s) => s.loadTerminal)
  useEffect(() => {
    void load()
  }, [load])
  return { rows, error, reload: () => void load() }
}

/** What a row says under its name: what it uses, its file and its last backup. */
function RowFacts({ row }: { row: McpTerminalRow }) {
  const { t } = useTranslation('marketplace')
  const file = <code>{homeShort(row.file)}</code>
  if (row.error) {
    return (
      <span className="mkt-dotted">
        <span data-tone="bad">{fileReason(t, row.error)}</span>
        {file}
      </span>
    )
  }
  if (row.unsupported) {
    return (
      <span className="mkt-dotted">
        <span>{t(`mcpTerminal.unsupported.${row.unsupported}`)}</span>
        {file}
      </span>
    )
  }
  return (
    <span className="mkt-dotted">
      {row.changed > 0 ? (
        <span data-tone="bad">{t('mcpTerminal.changed', { count: row.changed })}</span>
      ) : row.on ? (
        <span data-tone="good">{t('mcpTerminal.uses')}</span>
      ) : (
        <span>
          {row.own === 0 ? t('mcpTerminal.noOwn') : t('mcpTerminal.own', { count: row.own })}
        </span>
      )}
      {file}
      {row.shared && (
        <span>
          {t('mcpTerminal.shared', {
            apps: row.shared.map((app) => MCP_TERMINAL_APPS[app]).join(', '),
          })}
        </span>
      )}
      {row.on && row.backedUpAt !== null && (
        <span>{t('mcpTerminal.backedUp', { when: mediumAgo(row.backedUpAt) })}</span>
      )}
    </span>
  )
}

/** The switch, the ⋯ menu and the dialogs they open, for one agent. */
function TerminalControls({ row, menu = true }: { row: McpTerminalRow; menu?: boolean }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { nameOf, say } = useWording()
  const [dialog, setDialog] = useState<Dialog>(null)
  const name = nameOf(row.target)
  const disabled = !!row.unsupported || (!!row.error && !row.on)
  return (
    <>
      {row.changed > 0 && row.on && (
        <Button size="sm" variant="secondary" onClick={() => setDialog('drift')}>
          {t('mcpTerminal.review')}
        </Button>
      )}
      <SettingSwitch
        label={say('switch', row.target, { agent: name })}
        checked={row.on}
        disabled={disabled}
        onChange={(on) => setDialog(on ? 'on' : 'off')}
      />
      {menu && (
        <Dropdown
          align="end"
          items={[
            {
              label: t('mcp.showFile'),
              onSelect: () => void scope.api.showItem(row.file),
            },
            {
              label: t('mcpTerminal.restoreMenu'),
              disabled: row.backedUpAt === null,
              onSelect: () => setDialog('backups'),
            },
            ...(row.on
              ? [{ label: t('mcpTerminal.turnOff'), onSelect: () => setDialog('off') }]
              : []),
          ]}
          trigger={({ open, toggle }) => (
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('mcpTerminal.menu', { agent: name })}
              aria-expanded={open}
              onClick={toggle}
            >
              <Icon icon={MoreHorizontalIcon} size={16} />
            </Button>
          )}
        />
      )}
      <TerminalDialogs row={row} dialog={dialog} close={() => setDialog(null)} />
    </>
  )
}

function TerminalDialogs({
  row,
  dialog,
  close,
}: {
  row: McpTerminalRow
  dialog: Dialog
  close(): void
}) {
  return (
    <>
      {dialog === 'on' && <TurnOnDialog target={row.target} close={close} />}
      {dialog === 'off' && <TurnOffDialog row={row} close={close} />}
      {dialog === 'drift' && <DriftDialog row={row} close={close} />}
      {dialog === 'backups' && <BackupsDialog row={row} close={close} />}
    </>
  )
}

/** Every agent and app on this computer that can use Kettu's servers, a line each. */
function TerminalRows() {
  const { t } = useTranslation('marketplace')
  const { nameOf } = useWording()
  const { rows, error, reload } = useTerminalRows()
  const login = useLoginState()
  const { useSettingsStore } = useHostScope()
  const using = (rows ?? []).filter((row) => row.on).length
  return (
    <>
      <p>{t('mcpTerminal.lede')}</p>
      {error && (
        <Tray>
          <TrayLine icon={Alert02Icon} title={t('mcpTerminal.failed')}>
            <MarketButton onClick={reload}>{t('mcp.retry')}</MarketButton>
          </TrayLine>
        </Tray>
      )}
      {!rows && !error && <MarketRing />}
      {rows && rows.length > 0 && (
        <Tray className="mkt-lines--tall">
          {rows.map((row) => (
            <TrayLine
              key={row.target}
              icon={<TargetIcon target={row.target} />}
              title={nameOf(row.target)}
              line={<RowFacts row={row} />}
            >
              <TerminalControls row={row} />
            </TrayLine>
          ))}
        </Tray>
      )}
      {login.local && !login.on && using > 0 && (
        <Tray>
          <TrayLine icon={Alert02Icon} role="status" title={t('mcpTerminal.loginNote')}>
            <MarketButton
              onClick={() => {
                void useSettingsStore
                  .getState()
                  .update({ general: { openAtLogin: true } })
                  .catch((reason: unknown) =>
                    toast(errorMessage(reason), undefined, { tone: 'warning' }),
                  )
              }}
            >
              {t('mcpTerminal.openAtLogin')}
            </MarketButton>
          </TrayLine>
        </Tray>
      )}
    </>
  )
}

function Group({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return (
    <DialogPart label={`${title} ${count}`}>
      {count > 0 ? <Tray className="mkt-lines--scroll">{children}</Tray> : children}
    </DialogPart>
  )
}

function Entry({
  icon,
  name,
  detail,
  tag,
  tone,
}: {
  icon: typeof File01Icon
  name: string
  detail?: ReactNode
  tag: string
  tone?: 'added' | 'removed'
}) {
  return (
    <TrayLine icon={icon} title={<code>{name}</code>} line={detail}>
      <span className="mkt-said" data-tone={tone}>
        {tag}
      </span>
    </TrayLine>
  )
}

/** Turning it on: what changes, in plain words, with the exact change under them. */
function TurnOnDialog({ target, close }: { target: McpTerminalTarget; close(): void }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { nameOf, say } = useWording()
  const login = useLoginState()
  const [plan, setPlan] = useState<McpTerminalPlan | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [atLogin, setAtLogin] = useState(true)
  const [exact, setExact] = useState(false)
  const [working, setWorking] = useState(false)
  const name = nameOf(target)
  const app = terminalApp(target)
  useEffect(() => {
    let live = true
    scope.request('market.mcpTerminalPlan', { target }).then(
      (next) => live && setPlan(next),
      (reason: unknown) => live && setError(failed(reason)),
    )
    return () => {
      live = false
    }
  }, [scope, target])
  const turnOn = async () => {
    if (!plan) return
    setWorking(true)
    try {
      await scope.request('market.mcpTerminalOn', { target, planId: plan.id })
      if (login.local && !login.on && atLogin) {
        void scope.useSettingsStore
          .getState()
          .update({ general: { openAtLogin: true } })
          .catch((reason: unknown) => toast(errorMessage(reason), undefined, { tone: 'warning' }))
      }
      toast(say('turnedOn', target, { agent: name }), undefined, { tone: 'success' })
      void scope.useMarketplaceStore.getState().loadTerminal()
      close()
    } catch (reason) {
      setError(failed(reason))
      setWorking(false)
    }
  }
  const servers = plan?.files.find((file) => file.kind === 'servers')
  const tools = plan?.files.find((file) => file.kind === 'tools')
  return (
    <McpConfirmation
      open
      onOpenChange={(open) => !open && close()}
      title={say('onTitle', target, { agent: name })}
    >
      <MarketDialogBody>
        {!plan && !error && <MarketRing />}
        <MarketDialogError>{error}</MarketDialogError>
        {plan && (
          <>
            <p>{t('mcpTerminal.onSub', { count: plan.files.length })}</p>
            <Tray>
              {plan.files.map((file) => (
                <TrayLine
                  key={file.path + file.kind}
                  icon={File01Icon}
                  title={<code>{homeShort(file.path)}</code>}
                  line={
                    file.kind === 'servers'
                      ? t('mcpTerminal.onlyKey', { key: file.keys.join(', ') })
                      : t('mcpTerminal.toolsKey', {
                          count: file.tools ?? 0,
                          key: file.keys.join(', '),
                        })
                  }
                >
                  <MarketButton look="quiet" onClick={() => void scope.api.showItem(file.path)}>
                    {t('mcpTerminal.show')}
                  </MarketButton>
                </TrayLine>
              ))}
            </Tray>
            {app && <p>{t('mcpTerminal.app.rule', { agent: name })}</p>}
            {plan.imports.length > 0 && (
              <Group
                title={t(app ? 'mcpTerminal.app.importsFirst' : 'mcpTerminal.importsFirst', {
                  agent: name,
                })}
                count={plan.imports.length}
              >
                {plan.imports.map((item) => (
                  <Entry
                    key={item.name}
                    icon={item.keys ? Key01Icon : File01Icon}
                    name={item.name}
                    detail={
                      item.keys ? (
                        <span data-tone="bad">{t('mcpTerminal.keyMoves')}</span>
                      ) : (
                        <code>{item.command}</code>
                      )
                    }
                    tag={t('mcpTerminal.imported')}
                  />
                ))}
              </Group>
            )}
            <Group title={t('mcpTerminal.thenGets', { agent: name })} count={plan.entries.length}>
              {plan.entries.length === 0 && <p>{say('noServers', target, {})}</p>}
              {plan.entries.map((entry) => (
                <Entry
                  key={entry.name}
                  icon={File01Icon}
                  name={entry.name}
                  tag={t(entry.replaces ? 'mcpTerminal.replaces' : 'mcpTerminal.added')}
                  tone={entry.replaces ? undefined : 'added'}
                />
              ))}
            </Group>
            <p>{t('mcpTerminal.bridgeNote')}</p>
            {login.local && !login.on && (
              <Tray>
                <TrayChoice
                  many
                  on={atLogin}
                  title={t('mcpTerminal.openAtLogin')}
                  line={t('mcpTerminal.loginHint')}
                  onSelect={() => setAtLogin((value) => !value)}
                />
              </Tray>
            )}
            <button
              type="button"
              className="mkt-fold"
              aria-expanded={exact}
              onClick={() => setExact((value) => !value)}
            >
              {t('mcpTerminal.exact')}
              <Icon icon={ArrowDown01Icon} size={13} />
            </button>
            {exact && (
              <div className="mkt-diffs">
                {[servers, tools].map(
                  (file) =>
                    file && (
                      <Diff
                        key={file.path + file.kind}
                        path={file.path}
                        oldText={file.before}
                        newText={file.after}
                      />
                    ),
                )}
              </div>
            )}
          </>
        )}
      </MarketDialogBody>
      <MarketDialogFoot start={<em>{say('restartNote', target, { agent: name })}</em>}>
        <MarketButton onClick={close}>{t('mcpTerminal.cancel')}</MarketButton>
        <MarketButton look="main" disabled={!plan} busy={working} onClick={turnOn}>
          {t('mcpTerminal.turnOn')}
        </MarketButton>
      </MarketDialogFoot>
    </McpConfirmation>
  )
}

function TurnOffDialog({ row, close }: { row: McpTerminalRow; close(): void }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { nameOf, say } = useWording()
  const [plan, setPlan] = useState<McpTerminalOffPlan | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [working, setWorking] = useState(false)
  const name = nameOf(row.target)
  useEffect(() => {
    let live = true
    scope.request('market.mcpTerminalOffPlan', { target: row.target }).then(
      (next) => live && setPlan(next),
      (reason: unknown) => live && setError(failed(reason)),
    )
    return () => {
      live = false
    }
  }, [scope, row.target])
  const turnOff = async () => {
    setWorking(true)
    try {
      await scope.request('market.mcpTerminalOff', { target: row.target })
      toast(say('turnedOff', row.target, { agent: name }), undefined, { tone: 'success' })
      void scope.useMarketplaceStore.getState().loadTerminal()
      close()
    } catch (reason) {
      setError(failed(reason))
      setWorking(false)
    }
  }
  return (
    <McpConfirmation
      open
      onOpenChange={(open) => !open && close()}
      title={say('offTitle', row.target, { agent: name })}
    >
      <MarketDialogBody>
        <p>{t('mcpTerminal.offSub', { agent: name, file: homeShort(row.file) })}</p>
        {!plan && !error && <MarketRing />}
        <MarketDialogError>{error}</MarketDialogError>
        {plan && plan.back.length > 0 && (
          <Group title={t('mcpTerminal.comeBack', { agent: name })} count={plan.back.length}>
            {plan.back.map((item) => (
              <Entry
                key={item.name}
                icon={item.keys ? Key01Icon : File01Icon}
                name={item.name}
                detail={item.keys ? t('mcpTerminal.keyBack') : <code>{item.command}</code>}
                tag={t('mcpTerminal.back')}
              />
            ))}
          </Group>
        )}
        {plan && plan.removed.length > 0 && (
          <Group title={t('mcpTerminal.removedGroup')} count={plan.removed.length}>
            {plan.removed.map((entry) => (
              <Entry
                key={entry}
                icon={File01Icon}
                name={entry}
                detail={say('goesWithout', row.target, { agent: name })}
                tag={t('mcpTerminal.removed')}
                tone="removed"
              />
            ))}
          </Group>
        )}
        {plan && <p>{plan.tools > 0 ? t('mcpTerminal.offToolsNote') : t('mcpTerminal.offNote')}</p>}
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton onClick={close}>{t('mcpTerminal.cancel')}</MarketButton>
        <MarketButton look="main" disabled={!plan} busy={working} onClick={turnOff}>
          {t('mcpTerminal.turnOff')}
        </MarketButton>
      </MarketDialogFoot>
    </McpConfirmation>
  )
}

/** Entries changed outside Kettu: the user picks, for each, which one stays. */
export function DriftDialog({ row, close }: { row: McpTerminalRow; close(): void }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { nameOf, say } = useWording()
  const [drifts, setDrifts] = useState<McpTerminalDrift[] | null>(null)
  const [choices, setChoices] = useState<Record<string, McpTerminalChoice>>({})
  const [error, setError] = useState<string | null>(null)
  const [working, setWorking] = useState(false)
  const name = nameOf(row.target)
  useEffect(() => {
    let live = true
    scope.request('market.mcpTerminalDrift', { target: row.target }).then(
      (next) => {
        if (!live) return
        setDrifts(next)
        setChoices(Object.fromEntries(next.map((item) => [item.name, 'file' as const])))
      },
      (reason: unknown) => live && setError(failed(reason)),
    )
    return () => {
      live = false
    }
  }, [scope, row.target])
  const choose = (server: string, choice: McpTerminalChoice) =>
    setChoices((current) => ({ ...current, [server]: choice }))
  const applyChoices = async () => {
    setWorking(true)
    try {
      await scope.request('market.mcpTerminalResolve', { target: row.target, choices })
      void scope.useMarketplaceStore.getState().loadTerminal()
      void scope.useMarketplaceStore.getState().loadDiscovery()
      close()
    } catch (reason) {
      setError(failed(reason))
      setWorking(false)
    }
  }
  return (
    <McpConfirmation
      open
      onOpenChange={(open) => !open && close()}
      title={t('mcpTerminal.driftTitle', { agent: name })}
    >
      <MarketDialogBody>
        <p>{t('mcpTerminal.driftSub', { file: homeShort(row.file), count: row.changed })}</p>
        {!drifts && !error && <MarketRing />}
        <MarketDialogError>{error}</MarketDialogError>
        {drifts?.map((item) => (
          <DialogPart
            key={item.name}
            label={
              <>
                <code>{item.name}</code>
                <i>
                  {t(
                    item.kind === 'changed'
                      ? 'mcpTerminal.driftChanged'
                      : 'mcpTerminal.driftRemoved',
                  )}
                </i>
              </>
            }
          >
            <div className="mkt-lines" role="radiogroup" aria-label={item.name}>
              <TrayChoice
                on={choices[item.name] === 'file'}
                title={t(item.kind === 'changed' ? 'mcpTerminal.keepFile' : 'mcpTerminal.leaveOut')}
                line={
                  item.kind === 'changed'
                    ? [
                        item.command,
                        item.keys ? t('mcpTerminal.fileHasKey') : '',
                        t('mcpTerminal.keepFileHint', { agent: name }),
                      ]
                        .filter(Boolean)
                        .join(' · ')
                    : say('leaveOutHint', row.target, { agent: name })
                }
                onSelect={() => choose(item.name, 'file')}
              />
              <TrayChoice
                on={choices[item.name] === 'kettu'}
                title={t('mcpTerminal.putBack')}
                line={t('mcpTerminal.putBackHint', { agent: name })}
                onSelect={() => choose(item.name, 'kettu')}
              />
            </div>
          </DialogPart>
        ))}
      </MarketDialogBody>
      <MarketDialogFoot start={<em>{t('mcpTerminal.backupAgain')}</em>}>
        <MarketButton onClick={close}>{t('mcpTerminal.later')}</MarketButton>
        <MarketButton look="main" disabled={!drifts} busy={working} onClick={applyChoices}>
          {t('mcpTerminal.apply')}
        </MarketButton>
      </MarketDialogFoot>
    </McpConfirmation>
  )
}

export function TerminalManageDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation('marketplace')
  return (
    <McpConfirmation open={open} onOpenChange={onOpenChange} title={t('mcpTerminal.title')}>
      <MarketDialogBody>{open && <TerminalRows />}</MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton look="main" onClick={() => onOpenChange(false)}>
          {t('market.do.done')}
        </MarketButton>
      </MarketDialogFoot>
    </McpConfirmation>
  )
}

function backupTitle(t: TFunction<'marketplace'>, item: McpTerminalBackup) {
  const when = mediumAgo(item.at)
  if (item.first) return t('mcpTerminal.beforeTakeover', { when })
  return t(`mcpTerminal.before.${item.reason}`, { when })
}

function BackupsDialog({ row, close }: { row: McpTerminalRow; close(): void }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [backups, setBackups] = useState<McpTerminalBackup[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [working, setWorking] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    scope.request('market.mcpTerminalBackups', { target: row.target }).then(
      (next) => live && setBackups(next),
      (reason: unknown) => live && setError(failed(reason)),
    )
    return () => {
      live = false
    }
  }, [scope, row.target])
  const restore = async (backupId: string) => {
    setWorking(backupId)
    try {
      await scope.request('market.mcpTerminalRestore', { target: row.target, backupId })
      toast(t('mcpTerminal.restored', { file: homeShort(row.file) }), undefined, {
        tone: 'success',
      })
      void scope.useMarketplaceStore.getState().loadTerminal()
      close()
    } catch (reason) {
      setError(failed(reason))
      setWorking(null)
    }
  }
  return (
    <McpConfirmation
      open
      onOpenChange={(open) => !open && close()}
      title={t('mcpTerminal.restoreTitle', { file: homeShort(row.file) })}
    >
      <MarketDialogBody>
        <p>{t('mcpTerminal.restoreSub')}</p>
        {!backups && !error && <MarketRing />}
        <MarketDialogError>{error}</MarketDialogError>
        {backups && (
          <Tray className="mkt-lines--scroll">
            {backups.map((item) => (
              <TrayLine
                key={item.id}
                icon={Clock01Icon}
                title={backupTitle(t, item)}
                line={
                  item.first
                    ? t('mcpTerminal.ownAsYouHad')
                    : t('mcpTerminal.kettuServers', { count: item.servers })
                }
              >
                <MarketButton
                  busy={working === item.id}
                  disabled={working !== null}
                  onClick={() => void restore(item.id)}
                >
                  {t('mcpTerminal.restore')}
                </MarketButton>
              </TrayLine>
            ))}
          </Tray>
        )}
        <p data-tone="bad">{t('mcpTerminal.restoreWarn')}</p>
        <p>{t('mcpTerminal.sealed')}</p>
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton onClick={close}>{t('mcpTerminal.cancel')}</MarketButton>
      </MarketDialogFoot>
    </McpConfirmation>
  )
}
