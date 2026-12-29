// The groups of an agent's page: on or off, how it runs, its files and servers.

import { useEffect, useState } from 'react'
import { ComputerTerminal01Icon, Link01Icon, Shield01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import {
  isFullAccessMode,
  isUnrestrictedSandboxMode,
  takesClaudeSettings,
  takesCodebuddySettings,
  takesOptionalPermissionModes,
  takesStartMode,
} from '@shared/agents'
import { startingAgent } from '@shared/agent-availability'
import { harnessOf } from '@shared/agents'
import { ownMcpLimit } from '@shared/own-mcp'
import { piPermissionModesEnabled } from '@shared/settings'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { signInTerminal } from '@renderer/features/agents/sign-in-terminal'
import { usePluginName } from '@renderer/features/marketplace/plugin-hooks'
import { MODE_GLYPH, modeLook } from '@renderer/features/session/composer/modes'
import { Glyph } from '@renderer/features/shell/glyph'
import {
  optionsFailed,
  optionsLoaded,
  optionsOn,
  readHostAgentOptions,
  useAgentOptionsStore,
} from '@renderer/stores/agent-options'
import { useHostScope } from '@renderer/stores/host-scope'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import {
  openHarnessSettings,
  openMarketplace,
  resetNewSessionDefaultAgent,
} from '@renderer/stores/view'
import { FOLLOW_AGENT, harnessVersion, startModeView, useAction } from './agent-helpers'
import { CommandLine, Segmented, SetButton, SettingSelect, SettingSwitch, Skel } from './controls'
import { AgentProxyRow } from './agent-proxy-row'
import { ClaudeSettingsRows } from './claude-settings-rows'
import { CodebuddySettingsRows } from './codebuddy-settings-rows'
import { PlaceRow } from './places'
import { BlockLine, GroupLabel, RowFrame, RowGroup, RowLine, RowShell, RowText } from './rows'
import { entryText } from './model'
import { useApply } from './use-apply'
import type { AgyConfigMode } from './add-agent-dialog'

/** Turns the agent off and on: off, it never starts and nothing offers it, and nothing is lost. */
export function EnableGroup({ status }: { status: AgentStatus }) {
  const { hostId, useSettingsStore } = useHostScope()
  const { t } = useTranslation(['settings', 'common'])
  const [apply, error] = useApply()
  const [confirming, setConfirming] = useState(false)
  const stored = useSettingsStore((s) => s.settings.disabledAgents)
  const running = useSessionsStore(
    (s) =>
      Object.values(s.byId).filter(
        (session) =>
          hostOfSession(session) === hostId &&
          session.agentId === status.id &&
          (session.status === 'running' || session.status === 'awaiting_permission'),
      ).length,
  )
  // An older host reports nothing about it and takes no such setting.
  if (status.disabled === undefined) return null
  const off = stored ? stored.includes(status.id) : status.disabled
  const set = (disabled: boolean) => {
    const others = (stored ?? []).filter((id) => id !== status.id)
    apply({ disabledAgents: disabled ? [...others, status.id] : others })
    if (
      hostId !== null &&
      startingAgent(useSettingsStore.getState().settings.general) === status.id
    ) {
      resetNewSessionDefaultAgent(hostId)
    }
  }
  return (
    <section className="k-group">
      <RowGroup>
        <RowShell id="enabled">
          <RowLine
            text={
              <RowText
                name={entryText('agents.enabled').name}
                description={t(off ? 'agents.enable.off' : 'agents.enable.on')}
              />
            }
          >
            <SettingSwitch
              label={t('agents.enable.switch', { name: status.name })}
              checked={!off}
              onChange={(on) => (on || running === 0 ? set(!on) : setConfirming(true))}
            />
          </RowLine>
          {error && (
            <p role="status" className="k-row-note k-error" data-wrap="">
              {error}
            </p>
          )}
        </RowShell>
      </RowGroup>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('agents.enable.confirmTitle', { name: status.name })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('agents.enable.confirmBody', { count: running })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirming(false)
                set(true)
              }}
            >
              {t('agents.enable.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}

/** Settings › Agents › [Agent] › Run: harness link, start mode, proxy, and harness runtime options. */
export function RunGroup({ status }: { status: AgentStatus }) {
  const { hostId, useSettingsStore } = useHostScope()
  const { t } = useTranslation('settings')
  const piModesEnabled = useSettingsStore((s) => piPermissionModesEnabled(s.settings))
  const version = harnessVersion(status)
  const { plugin } = status
  const pluginName = usePluginName(plugin?.id ?? '', plugin?.name ?? '')
  const optionalModes = takesOptionalPermissionModes(status.id)
  const showStartMode = takesStartMode(status.id) && (!optionalModes || piModesEnabled)
  return (
    <section className="k-group" aria-label={t('agents.runGroup')}>
      <GroupLabel group={{ id: 'run', label: t('agents.runGroup') }} />
      <RowGroup>
        {plugin ? (
          <RowFrame
            text={<RowText name={t('agents.plugin')} description={t('agents.pluginNote')} />}
          >
            <span className="k-fact">{pluginName}</span>
            <SetButton
              variant="ghost"
              onClick={() =>
                openMarketplace({ item: `plugin:${plugin.id}`, tab: 'installed', hostId })
              }
            >
              {t('agents.openPlugin')}
            </SetButton>
          </RowFrame>
        ) : (
          <RowFrame text={<RowText name={t('agents.harness')} />}>
            <span className="k-fact">
              {version ? `${status.harnessName} ${version}` : status.harnessName}
            </span>
            <SetButton variant="ghost" onClick={() => openHarnessSettings(status.harnessId)}>
              {t('agents.openHarnessButton')}
            </SetButton>
          </RowFrame>
        )}
        {optionalModes && (
          <PiPermissionModesRow key={`pi-permission-modes-${status.id}`} status={status} />
        )}
        {showStartMode && <StartModeRow key={`start-mode-${status.id}`} status={status} />}
        <AgentProxyRow key={`proxy-${status.id}`} status={status} />
        {takesClaudeSettings(status.id) && (
          <ClaudeSettingsRows key={`claude-settings-${status.id}`} status={status} />
        )}
        {takesCodebuddySettings(status.id) && (
          <CodebuddySettingsRows key={`codebuddy-settings-${status.id}`} status={status} />
        )}
        {!status.isDefault && status.harnessId === 'antigravity' && status.isolation && (
          <AntigravityIsolationRows key={`agy-isolation-${status.id}`} status={status} />
        )}
      </RowGroup>
    </section>
  )
}

/** Settings › Agents › [Agent] › Files & servers: config folder/files and MCP servers. */
export function FilesAndServersGroup({ status }: { status: AgentStatus }) {
  const { hostId, useAgentsStore } = useHostScope()
  const { t } = useTranslation('settings')
  const limit = ownMcpLimit(harnessOf(status.id))
  const details = useAgentsStore((s) => s.details[status.id])
  return (
    <section className="k-group" aria-label={t('agents.filesAndServersGroup')}>
      <GroupLabel group={{ id: 'files-and-servers', label: t('agents.filesAndServersGroup') }} />
      <RowGroup>
        {details?.config.map((item) => (
          <PlaceRow
            key={item.id}
            name={t(`agents.config.${item.id}`)}
            item={item}
            note={item.id === 'folder' && status.configDir?.created && t('agents.createdByKettu')}
          />
        ))}
        <RowFrame
          id="mcp-servers"
          text={
            <RowText
              name={t('agents.mcpServers.name')}
              description={
                t('agents.mcpServers.description') +
                (limit ? t(`agents.mcpServers.limit.${limit}`, { agent: status.name }) : '')
              }
            />
          }
        >
          <SetButton
            variant="ghost"
            onClick={() => openMarketplace({ tab: 'installed', subtab: 'mcp', hostId })}
          >
            {t('agents.mcpServers.open')}
          </SetButton>
        </RowFrame>
      </RowGroup>
    </section>
  )
}

/** Per-account config isolation toggle and isolated external terminal command for Antigravity. */
function AntigravityIsolationRows({ status }: { status: AgentStatus }) {
  const { api, hostId } = useHostScope()
  const { t } = useTranslation('settings')
  const [act, busy, error] = useAction()
  const isolation = status.isolation
  if (!isolation) return null
  const mode: AgyConfigMode = isolation.sharedConfig ? 'shared' : 'isolated'
  return (
    <>
      <RowShell>
        <RowLine
          text={
            <RowText
              name={t('agents.antigravity.configModeRow')}
              description={t(
                mode === 'shared'
                  ? 'agents.antigravity.configSharedHint'
                  : 'agents.antigravity.configIsolatedHint',
              )}
            />
          }
        >
          <Segmented<AgyConfigMode>
            size="md"
            className="k-agy-seg"
            label={t('agents.antigravity.configModeRow')}
            value={mode}
            disabled={busy}
            options={[
              {
                value: 'isolated',
                label: t('agents.antigravity.configIsolatedShort'),
                icon: <Icon icon={Shield01Icon} size={13} />,
              },
              {
                value: 'shared',
                label: t('agents.antigravity.configSharedShort'),
                icon: <Icon icon={Link01Icon} size={13} />,
              },
            ]}
            onChange={(next) =>
              act(() => api.settings.setAgentSharedConfig(status.id, next === 'shared'))
            }
          />
        </RowLine>
        {error && (
          <p role="status" className="k-row-note k-error" data-wrap="">
            {error}
          </p>
        )}
      </RowShell>
      {isolation.terminalCommand && (
        <RowShell>
          <div className="k-block">
            <BlockLine
              text={
                <RowText
                  name={t('agents.antigravity.terminalRow')}
                  description={t('agents.antigravity.terminalRowHint')}
                />
              }
            >
              {hostId === null && (
                <SetButton
                  size="sm"
                  icon={<Icon icon={ComputerTerminal01Icon} size={13} />}
                  onClick={() => signInTerminal(status, isolation.terminalCommand!, hostId)}
                >
                  {t('agents.antigravity.openTerminalButton')}
                </SetButton>
              )}
            </BlockLine>
            <CommandLine command={isolation.terminalCommand} />
          </div>
        </RowShell>
      )}
    </>
  )
}

/** Opt-in toggle for Kettu-managed permission modes on Pi (off by default to keep Pi native). */
function PiPermissionModesRow({ status }: { status: AgentStatus }) {
  const { useSettingsStore } = useHostScope()
  const enabled = useSettingsStore((s) => piPermissionModesEnabled(s.settings))
  const [apply, error] = useApply()
  const { name, description } = entryText('agents.pi-permission-modes')
  return (
    <RowShell id="pi-permission-modes">
      <RowLine text={<RowText name={name} description={description} />}>
        <SettingSwitch
          label={name}
          checked={enabled}
          disabled={status.disabled}
          onChange={(on) => apply({ agents: { pi: { permissionModes: on } } })}
        />
      </RowLine>
      {error && (
        <p role="status" className="k-row-note k-error" data-wrap="">
          {error}
        </p>
      )}
    </RowShell>
  )
}

/** The permission mode the agent's new sessions start in, for the agents that take one. */
function StartModeRow({ status }: { status: AgentStatus }) {
  const { hostId, useSettingsStore } = useHostScope()
  const { t } = useTranslation('settings')
  const entry = useAgentOptionsStore((s) => optionsOn(s, hostId)[status.id])
  const loaded = useAgentOptionsStore((s) => optionsLoaded(s, hostId))
  const loadFailed = useAgentOptionsStore((s) => optionsFailed(s, hostId))
  // An older host sends no start modes.
  const stored = useSettingsStore((s) => s.settings.startModes?.[status.id])
  const [apply, error] = useApply()
  // Another host's options are read when a connection to it opens; Settings may come before.
  useEffect(() => {
    if (hostId === null || loaded) return
    // The row says that it failed.
    readHostAgentOptions(hostId).catch(() => {})
  }, [hostId, loaded])
  const view = startModeView({
    agentId: status.id,
    entry,
    loaded,
    failed: loadFailed,
    stored,
  })
  const note =
    error ??
    (view.state === 'unused'
      ? t('agents.startMode.unused')
      : view.state === 'failed'
        ? t('agents.startMode.readFailed')
        : null)
  const { name, description } = entryText('agents.start-mode')
  return (
    <RowShell id="start-mode">
      <RowLine text={<RowText name={name} description={description} />}>
        {view.state === 'loading' ? (
          <Skel width={210} shape="field" />
        ) : (
          <SettingSelect
            label={name}
            value={view.value}
            disabled={view.state !== 'ready'}
            options={[
              {
                value: FOLLOW_AGENT,
                label:
                  status.harnessId === 'claude-code' ||
                  status.harnessId === 'codex' ||
                  status.harnessId === 'deepseek' ||
                  status.harnessId === 'antigravity' ||
                  status.harnessId === 'grok' ||
                  status.harnessId === 'pi' ||
                  status.harnessId === 'omp'
                    ? t(`agents.startMode.follow.${status.harnessId}`)
                    : t('agentSettings.agent.followAgent'),
                icon: <AgentMark agent={status.id} size={14} hostId={hostId} />,
              },
              ...view.choices.map((choice, index) => {
                const danger =
                  isFullAccessMode(choice.value, status.id) ||
                  isUnrestrictedSandboxMode(choice.value)
                const prev = view.choices[index - 1]
                const prevDanger =
                  prev !== undefined &&
                  (isFullAccessMode(prev.value, status.id) || isUnrestrictedSandboxMode(prev.value))
                return {
                  value: choice.value,
                  label: choice.offered
                    ? choice.name
                    : t('agents.startMode.unoffered', { mode: choice.name }),
                  icon: (
                    <Glyph
                      icon={MODE_GLYPH[modeLook(choice.value, status.id)]}
                      size={14}
                      className={danger ? undefined : 'text-icon'}
                    />
                  ),
                  ...(index === 0 || (danger && !prevDanger) ? { divider: true } : {}),
                  danger,
                }
              }),
            ]}
            onChange={(next) =>
              apply({ startModes: { [status.id]: next === FOLLOW_AGENT ? null : next } })
            }
          />
        )}
      </RowLine>
      {note && (
        <p role="status" className={error ? 'k-row-note k-error' : 'k-row-note'} data-wrap="">
          {note}
        </p>
      )}
    </RowShell>
  )
}
