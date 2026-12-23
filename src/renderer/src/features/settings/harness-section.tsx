// Settings > Harnesses: the programs agents run on, how each is installed and updated, the program
// that runs and the agents that use it. Accounts and sign-in are Settings > Agents'.

import { useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  Download04Icon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { AgentStatus, AgentTask, ProgramMethod, VersionMoveReason } from '@shared/agent-host'
import {
  fleetHarnessRowId,
  isTargetHarness,
  parseFleetHarnessKey,
  resolveHarnessListUpdateAction,
} from '@shared/fleet-harness-updates'
import { skippedAgentVersion, updateAgents, updateOffer } from '@shared/agent-update-offer'
import { isHarnessInstalled } from '@shared/harness-install-state'
import type { HarnessId } from '@shared/thread'
import { AgentTile } from '@renderer/components/agents/agent-mark'
import { Icon } from '@renderer/components/affect/app-shell'
import { useRefresh } from '@renderer/components/refresh'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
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
import { DialogLedger, DialogOption } from '@renderer/components/ui/dialog-parts'
import { toast } from '@renderer/components/ui/toast'
import {
  cliOutdated,
  programUnchecked,
  readiness,
  showsCurrent,
} from '@renderer/features/agents/readiness'
import {
  foundBinary,
  harnessProblem,
  programCopy,
  programHere,
  type HarnessProblem,
} from '@renderer/features/agents/harness-problem'
import { adapterOnlyUpdate } from '@renderer/features/agents/updates'
import { PANEL } from '@renderer/features/session/entries/helpers'
import {
  requestFleetHarnessUpdates,
  unskipFleetHarnessUpdate,
} from '@renderer/features/updates/harness-updates'
import { manualUpdateText } from '@renderer/features/updates/manual-update'
import { mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import {
  awaitsPackage,
  harnessStatuses,
  ofHarness,
  usableAgents,
  type AgentsStoreHook,
} from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { useUpdatesStore } from '@renderer/stores/updates'
import { openAgentSettings, openHarnessSettings } from '@renderer/stores/view'
import { openFleetUpdatesSettings } from './host-sections'
import {
  ConfigFrame,
  DismissButton,
  Fact,
  Log,
  LogCopyButton,
  MovedAccountsNotice,
  FoundProgram,
  ProblemFixButton,
  TaskLog,
  WithCode,
} from './agent-parts'
import {
  installKind,
  installRoute,
  openInstall,
  startInstall,
  type InstallKind,
  type SettingsHook,
} from './harness-install'
import { harnessVersion, useAction, useHarnessCheck, VENDORS } from './agent-helpers'
import {
  CommandLine,
  ControlError,
  CopyAction,
  DangerButton,
  FindField,
  LoadingDots,
  Pill,
  SetButton,
  SettingSwitch,
} from './controls'
import { PathActions, PathLine } from './places'
import {
  FlashMark,
  GroupLabel,
  ItemPageHeader,
  ItemLine,
  ItemRow,
  Notice,
  RowFrame,
  RowGroup,
  RowText,
} from './rows'
import { environmentText } from './environment-text'
import { entryText } from './model'
import { useApply } from './use-apply'

type SettingsT = ReturnType<typeof useTranslation<'settings'>>['t']

function cancelTask(agents: AgentsStoreHook, harness: HarnessId): void {
  void agents.getState().cancelTask(harness)
}

/** Runs a failed install task again, by the route it took. */
function retryInstallTask(
  agents: AgentsStoreHook,
  settings: SettingsHook,
  harness: HarnessId,
  task: AgentTask,
): void {
  void startInstall(agents, settings, harness, installRoute(task))
}

/**
 * Quiet link pointing to Settings › Updates focused on a specific host's harness program. A version
 * the user skipped is named as skipped; Updates still installs it or stops skipping it.
 */
function HarnessUpdateAvailableLink({
  hostId,
  agentId,
  version,
}: {
  hostId: string | null
  agentId: AgentStatus['id']
  version: string | null | undefined
}) {
  const { useAgentsStore } = useHostScope()
  const { t } = useTranslation(['settings', 'updates'])
  const skipped = useAgentsStore((s) => {
    const status = s.byId[agentId]
    return status ? skippedAgentVersion(status) : null
  })
  return (
    <button
      type="button"
      className="k-host-update-link"
      data-tone={skipped ? 'quiet' : undefined}
      onClick={(event) => {
        event.stopPropagation()
        // Updates lists neither what a check by hand found with the host's checks off, nor a
        // harness without an agent that is on.
        const { byId, order } = useAgentsStore.getState()
        const status = byId[agentId]
        const agents = usableAgents(order, byId).filter((s) => s.harnessId === status?.harnessId)
        if (status && skipped && isWeb) {
          // Updates lists no harnesses in the browser; the harness's own page stops the skip.
          openHarnessSettings(status.harnessId)
        } else if (!status || updateAgents(agents).length > 0) {
          openFleetUpdatesSettings({ focusRow: fleetHarnessRowId(hostId, agentId) })
        } else if (updateOffer(status)) {
          const on = updateAgents(agents, undefined, (s) => !s.disabled)[0]
          void requestFleetHarnessUpdates([{ hostId, agentId: on?.id ?? agentId }])
        } else {
          openHarnessSettings(status.harnessId)
        }
      }}
    >
      <span>
        {skipped
          ? t('updates:version.skippedVersion', { version: version ?? skipped })
          : version
            ? t('harnesses.updateAvailable', { version })
            : t('harnesses.updateAvailableGeneric')}
      </span>
      <Icon icon={ArrowRight01Icon} size={12} />
    </button>
  )
}

function methodName(t: SettingsT, method: ProgramMethod): string {
  return t(`harnesses.methods.${method}`)
}

/** The small x inside a pill that cancels its task or dismisses its failure. */
function PillClose({
  label,
  tone,
  onClick,
}: {
  label: string
  tone: 'info' | 'error'
  onClick: () => void
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="k-pill-close"
      data-tone={tone}
    >
      <Icon icon={Cancel01Icon} size={10} />
    </button>
  )
}

/**
 * The end of a harness's row: how an install or update is going, the version that is out with
 * Update, Install, or that it is up to date once a check has run.
 */
function HarnessState({ status }: { status: AgentStatus }) {
  const { hostId, useAgentsStore, useSettingsStore } = useHostScope()
  const { t } = useTranslation('settings')
  const updated = useAgentsStore((s) => ofHarness(s.updated, status.harnessId))
  const taskError = useAgentsStore((s) => ofHarness(s.taskErrors, status.harnessId))
  const isThis = (key: string): boolean => {
    const target = parseFleetHarnessKey(key)
    return target !== null && isTargetHarness(target, hostId, status.id)
  }
  const queueState = useUpdatesStore((s) =>
    s.fleetHarnessWaiting.some(isThis)
      ? 'waiting'
      : s.fleetHarnessQueued.some(isThis)
        ? 'queued'
        : null,
  )
  const task: AgentTask | null = status.task
  const harness = status.harnessId
  if (task?.state === 'running' || status.state === 'installing') {
    return (
      <span className="k-end k-muted">
        <LoadingDots decorative className="size-3" />
        {t(task?.kind === 'update' ? 'agents.update.updating' : 'agents.install.installing')}
      </span>
    )
  }
  if (queueState === 'waiting') {
    return <Pill tone="warning">{t('agents.update.waitingForSessions')}</Pill>
  }
  if (queueState === 'queued') {
    return <Pill>{t('agents.update.queued')}</Pill>
  }
  if (task?.state === 'failed') {
    const updating = task.kind === 'update'
    return updating ? (
      <button
        type="button"
        data-tone="attention"
        className="k-host-update-link"
        title={task.error ?? undefined}
        onClick={(event) => {
          event.stopPropagation()
          openFleetUpdatesSettings({ focusRow: fleetHarnessRowId(hostId, status.id) })
        }}
      >
        <span>{t('agents.update.failed')}</span>
        <Icon icon={ArrowRight01Icon} size={12} />
      </button>
    ) : (
      <Pill tone="error" className="k-badge-error">
        <button
          type="button"
          title={task.error ?? undefined}
          onClick={() => retryInstallTask(useAgentsStore, useSettingsStore, harness, task)}
          className="k-badge-action"
        >
          <Icon icon={RefreshIcon} size={12} />
          {t('agents.install.failed')}
        </button>
        <PillClose
          label={t('agents.task.dismiss')}
          tone="error"
          onClick={() => cancelTask(useAgentsStore, harness)}
        />
      </Pill>
    )
  }
  if (taskError) {
    return (
      <Pill tone="error" className="k-badge-error" title={taskError.message}>
        <span className="k-badge-action">
          <Icon icon={AlertCircleIcon} size={12} />
          {t(
            taskError.kind === 'update'
              ? 'agents.update.failedTitle'
              : 'agents.install.failedTitle',
          )}
        </span>
        <PillClose
          label={t('agents.task.dismiss')}
          tone="error"
          onClick={() => cancelTask(useAgentsStore, harness)}
        />
      </Pill>
    )
  }
  if (status.uninstalled) {
    return (
      <SetButton onClick={() => void openInstall(harness, hostId)}>
        {t('agents.install.button')}
      </SetButton>
    )
  }
  const updateAction = resolveHarnessListUpdateAction(status, hostId)
  const cliUpdate = status.cli?.update
  const version = cliUpdate?.version ?? status.update?.cliVersion ?? status.update?.adapterVersion
  if (updateAction) {
    return <HarnessUpdateAvailableLink hostId={hostId} agentId={status.id} version={version} />
  }
  if (updated) return <StateDot label={t('agents.update.done')} />
  // A harness on the machine gets the fix for why it cannot run; one still to install keeps the
  // same Install as the rest, whose window says what it needs, unless no version fits at all.
  const problem = harnessProblem(status)
  if (problem?.reason.kind === 'no-version') return null
  if (problem && problem.fix !== 'install' && programHere(status)) {
    return problem.fix && <ProblemFixButton status={status} fix={problem.fix} />
  }
  if (status.versionWarning) {
    const { broken, supported } = status.versionWarning
    return (
      <Pill tone="attention">
        {t(
          broken || !supported
            ? 'harnesses.versionWarning.pillBroken'
            : 'harnesses.versionWarning.pillUnsupported',
        )}
      </Pill>
    )
  }
  const kind = installKind(status)
  // The SDK installs itself on first use beside the user's CLI.
  if (kind === 'package' && status.package?.isSdk) return null
  if (kind) {
    return (
      <SetButton onClick={() => void openInstall(harness, hostId)}>
        {t('agents.install.button')}
      </SetButton>
    )
  }
  if (status.cli?.newerVersion) {
    return (
      <HarnessUpdateAvailableLink
        hostId={hostId}
        agentId={status.id}
        version={status.cli.newerVersion}
      />
    )
  }
  return showsCurrent(status) ? <StateDot label={t('agents.update.upToDate')} /> : null
}

/** A state in the success color's dot, such as Up to date. */
function StateDot({ label }: { label: string }) {
  return <Pill tone="success">{label}</Pill>
}

/** Subscribes to a single harness status only while the Harnesses list row is mounted. */
export function HarnessListItemById({ harnessId }: { harnessId: HarnessId }) {
  const { useAgentsStore } = useHostScope()
  const status = useAgentsStore((s) =>
    harnessStatuses(s.order, s.byId).find((h) => h.harnessId === harnessId),
  )
  return status ? <HarnessListItem status={status} /> : null
}

/** One harness in the list: its version and how many agents use it, or what it needs first. */
export function HarnessListItem({ status }: { status: AgentStatus }) {
  const { useAgentsStore } = useHostScope()
  const { t } = useTranslation('settings')
  const taskError = useAgentsStore((s) => ofHarness(s.taskErrors, status.harnessId))
  const agents = useAgentsStore(
    (s) => usableAgents(s.order, s.byId).filter((a) => a.harnessId === status.harnessId).length,
  )
  const r = readiness(status)
  const problem = harnessProblem(status)
  const version = harnessVersion(status)
  const kind = installKind(status)
  const summary: ReactNode =
    status.task?.state === 'running' ? (
      (status.task.progress.at(-1) ?? status.task.command)
    ) : status.state === 'installing' ? (
      (status.progress.at(-1) ?? t('agents.install.installing'))
    ) : status.task?.state === 'failed' ? (
      <span className="k-danger">{status.task.error}</span>
    ) : taskError ? (
      <span className="k-danger">{taskError.message}</span>
    ) : problem?.reason.kind === 'too-old' ? (
      [version, problem.label].filter(Boolean).join(' · ')
    ) : awaitsPackage(status) && status.package?.isSdk ? (
      t('agents.installsOnFirstUse')
    ) : kind === 'package' && status.package?.isSdk ? (
      // Beside the user's own CLI the SDK installs itself on the first start.
      [version, t('harnesses.sdkOnFirstUse')].filter(Boolean).join(' · ')
    ) : problem?.reason.kind === 'cannot-run' && problem.reason.missing ? (
      problem.label
    ) : problem ? (
      <WithCode text={problem.text} />
    ) : r.kind === 'failed' ? (
      <WithCode text={r.message} />
    ) : (
      [
        version,
        programCopy(status),
        agents > 0 ? t('harnesses.agentCount', { count: agents }) : null,
      ]
        .filter(Boolean)
        .join(' · ')
    )
  return (
    <ItemRow
      item={status.harnessId}
      label={status.harnessName}
      onOpen={() => openHarnessSettings(status.harnessId)}
      tile={<AgentTile agent={status.harnessId} size={32} />}
      name={
        <span className="k-name" title={status.harnessName}>
          {status.harnessName}
        </span>
      }
      right={<HarnessState status={status} />}
    >
      {summary && <ItemLine>{summary}</ItemLine>}
    </ItemRow>
  )
}

/** Compact search field for the Not installed group header; filters live while deferring IME preedit. */
export function HarnessMissingSearch({
  value,
  onChange,
}: {
  value: string
  onChange: (value: string) => void
}) {
  const { t } = useTranslation('settings')
  return (
    <FindField
      value={value}
      onChange={onChange}
      label={t('harnesses.searchPlaceholder')}
      clearLabel={t('page.clearSearch')}
      className="k-find--compact"
      deferComposing
    />
  )
}

/** A harness's own page: its version and updates, the program that runs, and its agents. */
export function HarnessPage({ harnessId }: { harnessId: HarnessId }) {
  const { useAgentsStore } = useHostScope()
  const status = useAgentsStore((s) => s.byId[harnessId])
  useHarnessCheck(harnessId)
  if (!status) return <HarnessPageHeader status={null} />
  return <HarnessPageBody status={status} />
}

function HarnessPageHeader({ status }: { status: AgentStatus | null }) {
  const { t } = useTranslation('settings')
  return (
    <ItemPageHeader
      back={t('sections.harnesses')}
      onBack={() => openHarnessSettings(null)}
      item={status?.harnessId ?? 'harness'}
      icon={status && <AgentTile agent={status.harnessId} size={42} />}
      title={status?.harnessName ?? null}
      subtitle={status && <HarnessPageLine status={status} />}
    />
  )
}

/** Describes the vendor and transport Kettu uses for this harness. */
function harnessConnection(t: SettingsT, status: AgentStatus, vendor: string): string {
  const pkgName = status.package?.name.split('/').at(-1)
  const adapter = pkgName && pkgName !== status.harnessId ? pkgName : undefined
  switch (status.protocol) {
    case 'claude-sdk':
    case 'codex-app-server':
    case 'dsh-sdk':
    case 'zcode-cli':
      return t('agents.ownInterface', { vendor })
    case 'pi-rpc':
      return t('agents.rpcMode', { vendor })
    case 'opencode-server':
      return t('agents.ownServer', { vendor })
    case 'cline-sdk':
      return t('agents.ownSdk', { vendor })
    case 'acp':
    case 'acp-folders':
    case 'acp-providers':
      return adapter ? t('agents.via', { vendor, adapter }) : t('agents.direct', { vendor })
    default:
      // Older hosts omit `protocol`, and uninstalled preferred-protocol harnesses report `null`.
      if (status.harnessId === 'opencode') return t('agents.ownServerWithAcpFallback', { vendor })
      if (status.harnessId === 'cline') return t('agents.ownSdkWithAcpFallback', { vendor })
      if (status.harnessId === 'pi') return t('agents.rpcMode', { vendor })
      if (
        status.package?.isSdk ||
        status.harnessId === 'codex' ||
        status.harnessId === 'deepseek' ||
        status.harnessId === 'zcode'
      ) {
        return t('agents.ownInterface', { vendor })
      }
      return adapter ? t('agents.via', { vendor, adapter }) : t('agents.direct', { vendor })
  }
}

/** The line under a harness's title: who makes it and how Kettu drives it. */
function HarnessPageLine({ status }: { status: AgentStatus }) {
  const { t } = useTranslation('settings')
  const vendor = VENDORS[status.harnessId]
  if (!vendor) return null
  return <span className="k-name">{harnessConnection(t, status, vendor)}</span>
}

function HarnessPageBody({ status }: { status: AgentStatus }) {
  const { request, useAgentsStore } = useHostScope()
  const { t } = useTranslation(['settings', 'common'])
  const environment = useAgentsStore((s) => s.environment)
  const [act, busy, error] = useAction()
  const r = readiness(status)
  const problem = harnessProblem(status)
  const installed = isHarnessInstalled(status)
  const kind = installKind(status)
  // Installing fixes a missing harness, and the version notices a program too old.
  const ownNotice =
    problem && problem.fix !== 'install' && problem.reason.kind !== 'too-old' ? problem : null
  return (
    <div>
      <HarnessPageHeader status={status} />

      <div>
        {r.kind !== 'failed' && r.kind !== 'missing' && status.detail && (
          <p className="ui-sg-hint" data-selectable="">
            <WithCode text={status.detail} />
          </p>
        )}
        {ownNotice && <ProblemNotice status={status} problem={ownNotice} />}
        {error && (
          <p className="ui-sg-hint k-error" data-wrap="">
            {error}
          </p>
        )}

        {status.movedAccounts && <MovedAccountsNotice status={status} />}
        {status.harnessNote && (
          <Notice variant="warning" title={status.harnessNote.title}>
            <span data-selectable="">
              <WithCode text={status.harnessNote.body} />
            </span>
          </Notice>
        )}
        {status.failedVersion && <FailedVersionNotice status={status} />}
        {status.versionWarning && <VersionWarningNotice status={status} />}
        <TaskNotice status={status} installed={installed} />
        {r.kind === 'failed' && !status.task && (
          <Notice
            variant="error"
            title={t('harnesses.startFailedTitle', { name: status.harnessName })}
            action={
              <SetButton
                variant="primary"
                loading={busy}
                onClick={() => act(() => request('agents.retry', { agentId: status.id }))}
              >
                {t('common:actions.retry')}
              </SetButton>
            }
          >
            <span data-selectable="">
              <WithCode text={r.message} />
            </span>
          </Notice>
        )}
        {kind && !ownNotice && <InstallNotice status={status} kind={kind} />}

        <VersionGroup status={status} />
        <ProgramGroup status={status} />
        {status.package && <PackageGroup status={status} />}
        <AgentsGroup status={status} />

        {installed && (
          <Collapsible className="k-group">
            <CollapsibleTrigger className="ui-sg-head k-disclosure">
              <Icon icon={ArrowDown01Icon} size={14} />
              {t('agents.advanced')}
            </CollapsibleTrigger>
            <CollapsibleContent className={PANEL}>
              <div className="k-disclosure__body">
                <RowGroup>
                  <RowFrame
                    text={
                      <RowText
                        name={t('agents.launch')}
                        description={
                          <code className="k-mono k-break" data-selectable="">
                            {status.launchCommand}
                          </code>
                        }
                      />
                    }
                  >
                    <CopyAction text={status.launchCommand} label={t('agents.copyLaunch')} />
                  </RowFrame>
                  {status.package?.installed && (
                    <RowFrame
                      text={
                        <RowText
                          name={t('harnesses.reinstall', { name: status.package.name })}
                          description={t('harnesses.reinstallBody')}
                        />
                      }
                    >
                      <SetButton
                        loading={busy}
                        disabled={r.kind === 'installing' || r.kind === 'starting'}
                        onClick={() =>
                          act(() => request('agents.reinstall', { agentId: status.harnessId }))
                        }
                      >
                        {t('agents.reinstall')}
                      </SetButton>
                    </RowFrame>
                  )}
                  {status.package && !status.package.isSdk && environment?.nodeVersion && (
                    <Fact name="Node.js" mono>
                      {environment.nodeVersion}
                    </Fact>
                  )}
                </RowGroup>
              </div>
            </CollapsibleContent>
          </Collapsible>
        )}
        {installed && <UninstallGroup status={status} />}
      </div>
    </div>
  )
}

/**
 * Uninstalls what Kettu installed for the harness, and its agents, while the user's own program
 * and configuration stay; offers to remove the program too when its install route can.
 */
function UninstallGroup({ status }: { status: AgentStatus }) {
  return (
    <section className="k-group">
      <RowGroup>
        <UninstallRow status={status} />
      </RowGroup>
    </section>
  )
}

function UninstallRow({ status }: { status: AgentStatus }) {
  const { api, request, useAgentsStore, useSettingsStore } = useHostScope()
  const { t } = useTranslation(['settings', 'common'])
  const [open, setOpen] = useState(false)
  const [removeProgram, setRemoveProgram] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const uninstall = async (): Promise<void> => {
    if (busy) return
    setOpen(false)
    setBusy(true)
    setError(null)
    try {
      const result = await request('agents.uninstall', {
        agentId: status.harnessId,
        removeProgram,
      })
      const agents = useAgentsStore.getState()
      const ids = agents.order.filter(
        (id) =>
          agents.byId[id]?.harnessId === status.harnessId && agents.byId[id]?.registered !== false,
      )
      for (const id of ids) await api.settings.removeAgent(id, false)
      await useSettingsStore.getState().update({
        agents: { [status.harnessId]: { uninstalled: true, enabled: false } },
      })
      openHarnessSettings(null)
      if (result.error) toast(result.error, undefined, { tone: 'warning' })
    } catch (e) {
      setError(errorMessage(e))
      setBusy(false)
    }
  }
  return (
    <>
      <RowFrame
        text={
          <RowText
            name={t('harnesses.uninstall.name', { name: status.harnessName })}
            description={t('harnesses.uninstall.description')}
          />
        }
      >
        <ControlError error={error} />
        <DangerButton
          busy={busy}
          onClick={() => {
            setError(null)
            setRemoveProgram(false)
            setOpen(true)
          }}
        >
          {t('harnesses.uninstall.button')}
        </DangerButton>
      </RowFrame>
      <AlertDialog protected surface="confirm" open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('harnesses.uninstall.title', { name: status.harnessName })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('harnesses.uninstall.body', { name: status.harnessName })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <DialogLedger
            rows={[
              {
                label: t('common:dialog.stays'),
                items: [
                  t('harnesses.uninstall.keepsSessions'),
                  status.uninstallCommand
                    ? t('harnesses.uninstall.keepsConfig')
                    : t('harnesses.uninstall.keepsAll'),
                ],
              },
            ]}
          />
          {status.uninstallCommand && (
            <DialogOption
              checked={removeProgram}
              onCheckedChange={setRemoveProgram}
              label={t('harnesses.uninstall.program')}
              hint={
                <code className="font-mono break-all" data-selectable="">
                  {status.uninstallCommand}
                </code>
              }
            />
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void uninstall()}>
              {t('harnesses.uninstall.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/** The harness's version, whether a newer one exists, and the check for it. */
function VersionGroup({ status }: { status: AgentStatus }) {
  const { t } = useTranslation('settings')
  return (
    <section className="k-group" aria-label={t('agents.versionGroup')}>
      <GroupLabel group={{ id: 'version', label: t('agents.versionGroup') }} />
      <RowGroup>
        <VersionRow status={status} />
        {status.automatic && !status.package?.isSdk && <AutomaticUpdatesRow status={status} />}
      </RowGroup>
    </section>
  )
}

/** The harness's version as status only, with a link to Updates when a newer version is available. */
function VersionRow({ status }: { status: AgentStatus }) {
  const { hostId } = useHostScope()
  const { t } = useTranslation(['settings', 'updates'])
  const now = useNow()
  const version = harnessVersion(status)
  const checkedAt = status.updateCheckedAt
  const checks =
    !programUnchecked(status) &&
    (!!status.package || !!status.cli || !!status.release?.registry || checkedAt !== null)
  const updating = status.task?.kind === 'update' && status.task.state === 'running'
  const next =
    status.cli?.update?.version ??
    status.cli?.newerVersion ??
    status.update?.cliVersion ??
    status.update?.adapterVersion ??
    null
  const skipped = skippedAgentVersion(status)
  // A stale check does not make a missing program current, so it gets no green dot.
  const current = !next && !status.update && showsCurrent(status)
  const stated = !!next || !!status.update || current
  const line: ReactNode = !checks ? (
    t('agents.ownInstaller')
  ) : updating ? (
    t('agents.update.updating')
  ) : (
    <>
      {stated && !skipped && (
        <span aria-hidden className="k-dot" data-tone={next || status.update ? 'new' : 'ok'} />
      )}
      {skipped
        ? t('updates:version.skippedNote')
        : next
          ? t('agents.update.released', { version: next })
          : status.update && status.automatic?.back
            ? t(SWITCH_BACK_LINE[status.automatic.backReason ?? 'registry'], {
                version: status.update.adapterVersion,
              })
            : status.update
              ? t(
                  status.package?.isSdk
                    ? 'agents.update.sdkReleased'
                    : status.package
                      ? 'agents.update.adapterReleased'
                      : 'agents.update.released',
                  {
                    version: status.update.adapterVersion,
                  },
                )
              : current
                ? t('agents.update.upToDate')
                : null}
      <span>
        {stated && ' · '}
        {checkedAt
          ? t('agents.update.checkedAgo', { ago: mediumAgo(checkedAt, now) })
          : t('agents.update.notChecked')}
      </span>
    </>
  )
  return (
    <RowFrame
      text={
        <RowText
          name={
            version ? (
              <span className="k-mono" data-selectable="">
                {version}
              </span>
            ) : (
              <span className="k-muted">{t('agents.notReported')}</span>
            )
          }
          description={line}
        />
      }
    >
      {skipped && !updating && (
        <SetButton onClick={() => unskipFleetHarnessUpdate(hostId, status.id)}>
          {t('updates:version.stopSkipping')}
        </SetButton>
      )}
      {(next || status.update) && !updating && (!!status.update || !status.cli?.manual) && (
        <HarnessUpdateAvailableLink hostId={hostId} agentId={status.id} version={next} />
      )}
    </RowFrame>
  )
}

/** What says why a harness went back to an older version, by what withdrew the one it had. */
const WENT_BACK = {
  registry: 'harnesses.autoUpdate.wentBack',
  broken: 'harnesses.autoUpdate.wentBackBroken',
  manifest: 'harnesses.autoUpdate.wentBackManifest',
  bundled: 'harnesses.autoUpdate.wentBackBundled',
} as const satisfies Record<VersionMoveReason, string>

const SWITCH_BACK_LINE = {
  registry: 'harnesses.switchBack.line',
  broken: 'harnesses.switchBack.lineBroken',
  manifest: 'harnesses.switchBack.lineManifest',
  bundled: 'harnesses.switchBack.lineBundled',
} as const satisfies Record<VersionMoveReason, string>

/**
 * The switch for Kettu's own install of a harness to follow its target by itself, from the ACP
 * Registry or Kettu's checks, and the last move it made: an update, or a switch back after a
 * withdrawal, and why. A version without a checksum, which it does not install, is offered here
 * by hand.
 */
function AutomaticUpdatesRow({ status }: { status: AgentStatus }) {
  const { hostId } = useHostScope()
  const { t } = useTranslation('settings')
  const now = useNow()
  const [apply, error] = useApply()
  const automatic = status.automatic
  if (!automatic) return null
  const { moved } = automatic
  const ago = moved ? mediumAgo(moved.at, now) : ''
  const kettu = automatic.follows === 'kettu'
  const sdk = status.package?.isSdk === true
  const command = status.cli?.command ?? status.harnessName
  const unchecked =
    automatic.on && automatic.noChecksum && status.update ? status.update.adapterVersion : null
  const busy = status.task?.state === 'running'
  const line = unchecked
    ? t('harnesses.autoUpdate.noChecksum')
    : !automatic.on
      ? sdk
        ? t('harnesses.autoUpdate.offSdk', { command })
        : t(kettu ? 'harnesses.autoUpdate.offKettu' : 'harnesses.autoUpdate.off')
      : moved
        ? t(
            moved.withdrawn
              ? WENT_BACK[moved.reason ?? 'registry']
              : 'harnesses.autoUpdate.updated',
            {
              from: moved.from,
              to: moved.to,
              ago,
            },
          )
        : sdk
          ? t('harnesses.autoUpdate.onSdk', { command })
          : t(kettu ? 'harnesses.autoUpdate.onKettu' : 'harnesses.autoUpdate.on')
  return (
    <RowFrame
      id="auto-update"
      text={<RowText name={entryText('harnesses.auto-update').name} description={line} />}
    >
      <ControlError error={error} />
      {unchecked && !busy && (
        <HarnessUpdateAvailableLink hostId={hostId} agentId={status.id} version={unchecked} />
      )}
      <SettingSwitch
        label={t('harnesses.autoUpdate.name')}
        checked={automatic.on}
        onChange={(on) => apply({ agents: { [status.harnessId]: { autoUpdate: on } } })}
      />
    </RowFrame>
  )
}

/** A new version that did not start, the version that runs in its place, and why. */
function FailedVersionNotice({ status }: { status: AgentStatus }) {
  const { t } = useTranslation('settings')
  const failed = status.failedVersion
  if (!failed) return null
  const name = status.harnessName
  return (
    <Notice
      variant="warning"
      title={t('harnesses.failedVersion.title', { name, version: failed.version })}
      more={<span data-selectable="">{failed.reason}</span>}
    >
      {failed.runs
        ? t('harnesses.failedVersion.body', { version: failed.version, runs: failed.runs })
        : t('harnesses.failedVersion.bodyNone', { version: failed.version })}
    </Notice>
  )
}

/**
 * The user's own program is a version Kettu's checks say does not work: what to change it to, and
 * the update that does when there is one. Kettu never installs a chosen version of it.
 */
function VersionWarningNotice({ status }: { status: AgentStatus }) {
  const { hostId } = useHostScope()
  const { t } = useTranslation('settings')
  const warning = status.versionWarning
  if (!warning) return null
  const name = status.harnessName
  const update = status.cli?.update ?? null
  const busy = status.task?.state === 'running'
  return (
    <Notice
      variant="warning"
      title={
        warning.broken || !warning.supported
          ? t('harnesses.versionWarning.brokenTitle', { name, version: warning.version })
          : t('harnesses.versionWarning.unsupportedTitle', {
              name,
              version: warning.version,
              supported: warning.supported,
            })
      }
      action={
        update && !busy ? (
          <HarnessUpdateAvailableLink
            hostId={hostId}
            agentId={status.id}
            version={update.version}
          />
        ) : undefined
      }
      more={update ? <CommandLine command={update.command} /> : undefined}
    >
      {update
        ? t('harnesses.versionWarning.bodyUpdate', { update: update.version })
        : warning.recommended
          ? t('harnesses.versionWarning.bodyRecommended', {
              name,
              recommended: warning.recommended,
            })
          : t('harnesses.versionWarning.bodyOther', { name })}
    </Notice>
  )
}

/** An update on offer, under way, failed or just done, in one notice under the page's title. */
function TaskNotice({ status, installed }: { status: AgentStatus; installed: boolean }) {
  const { hostId, useAgentsStore } = useHostScope()
  const { t } = useTranslation(['settings', 'common', 'agents', 'updates'])
  const { t: tUpdates } = useTranslation('updates')
  const manual = status.cli?.manual
  const updated = useAgentsStore((s) => ofHarness(s.updated, status.harnessId))
  const taskError = useAgentsStore((s) => ofHarness(s.taskErrors, status.harnessId))
  const [doneSeen, setDoneSeen] = useState(false)
  const [act, rechecking] = useAction()
  const name = status.harnessName
  const harness = status.harnessId
  // An install of a harness that is not installed shows in its install notice instead.
  const task = status.task && (status.task.kind === 'update' || installed) ? status.task : null
  const updating = task?.kind === 'update'
  const version = harnessVersion(status)
  const cliUpdate = status.cli?.update ?? null
  const next = cliUpdate?.version ?? status.update?.cliVersion ?? status.update?.adapterVersion
  if (task?.state === 'running') {
    return (
      <Notice
        variant="info"
        icon={<LoadingDots decorative className="size-4" />}
        title={
          updating && next
            ? t('agents.update.progressTitleTo', { name, version: next })
            : t(updating ? 'agents.update.progressTitle' : 'agents.install.progressTitle', {
                name,
              })
        }
        action={
          <SetButton onClick={() => cancelTask(useAgentsStore, harness)}>
            {t(updating ? 'agents.update.cancel' : 'agents.install.cancel')}
          </SetButton>
        }
        more={<TaskLog task={task} />}
      >
        {updating ? t('agents.update.progressBody') : (task.progress.at(-1) ?? task.command)}
      </Notice>
    )
  }
  if (task?.state === 'failed') return <FailedTaskNotice status={status} task={task} />
  if (taskError && !status.task) {
    return (
      <Notice
        variant="error"
        title={t(
          taskError.kind === 'update' ? 'agents.update.failedTitle' : 'agents.install.failedTitle',
        )}
        action={<DismissButton onClick={() => cancelTask(useAgentsStore, harness)} />}
      >
        <span data-selectable="">{taskError.message}</span>
      </Notice>
    )
  }
  const minimum = cliOutdated(status)
  // A skipped version gets no notice of its own; a program too old to run still says so.
  const skipped = skippedAgentVersion(status) !== null
  // The notice about a version that does not work offers the update itself.
  if (cliUpdate && !status.versionWarning && (!skipped || minimum !== null)) {
    const outdated = minimum !== null
    return (
      <Notice
        variant={outdated ? 'warning' : 'info'}
        icon={outdated ? undefined : <Icon icon={Download04Icon} size={16} />}
        title={
          outdated
            ? t('agents:problem.tooOldAt', { version: minimum ?? '' })
            : t('agents.update.noticeTitle', { name, version: cliUpdate.version })
        }
        action={
          <HarnessUpdateAvailableLink
            hostId={hostId}
            agentId={status.id}
            version={cliUpdate.version}
          />
        }
        more={
          <>
            <CommandLine command={cliUpdate.command} />
            {status.cli?.installed && (
              <span className="ui-sg-hint k-break" data-selectable="">
                {t('updates:command.copyInUse', { path: status.cli.installed.path })}
              </span>
            )}
          </>
        }
      >
        {outdated
          ? t('harnesses.cliOutdated', { name, current: version ?? '' })
          : t(status.package?.isSdk ? 'harnesses.cliUpdateBodySdk' : 'harnesses.cliUpdateBody', {
              current: version ?? '',
              name,
            })}
      </Notice>
    )
  }
  // No update command is known, such as for a program installed some other way.
  if (minimum !== null) {
    return (
      <Notice
        variant="warning"
        title={t('agents:problem.tooOldAt', { version: minimum })}
        action={
          <SetButton
            variant="primary"
            loading={rechecking}
            onClick={() => act(() => useAgentsStore.getState().reloadEnvironment())}
          >
            {t('harnesses.recheck')}
          </SetButton>
        }
      >
        {t('harnesses.cliOutdatedManual', { name, current: version ?? '', minimum })}
        {manual && ` ${manualUpdateText(tUpdates, name, manual)}`}
      </Notice>
    )
  }
  if (manual && status.cli?.newerVersion && !status.update && !skipped) {
    return (
      <Notice
        variant="info"
        icon={<Icon icon={Download04Icon} size={16} />}
        title={t('agents.update.noticeTitle', { name, version: status.cli.newerVersion })}
        more={
          status.cli.installed && (
            <span className="ui-sg-hint k-break" data-selectable="">
              {t('updates:manual.copyInUse', { path: status.cli.installed.path })}
            </span>
          )
        }
      >
        {manualUpdateText(tUpdates, name, manual)}
      </Notice>
    )
  }
  if (status.update && status.automatic?.back) {
    // Beside the user's own CLI, what moves is the SDK, so it is named, not the harness.
    const moving = adapterOnlyUpdate(status)
    const current = moving
      ? moving.version
      : (status.release?.version ?? status.package?.version ?? version ?? '')
    const to = status.update.adapterVersion
    const reason = status.automatic.backReason ?? 'registry'
    return (
      <Notice
        variant="warning"
        title={t(
          reason === 'registry'
            ? 'harnesses.switchBack.title'
            : reason === 'broken'
              ? 'harnesses.switchBack.titleBroken'
              : 'harnesses.switchBack.titleKettu',
          { name: moving?.name ?? name, current },
        )}
        action={<HarnessUpdateAvailableLink hostId={hostId} agentId={status.id} version={to} />}
      >
        {t(reason === 'registry' ? 'harnesses.switchBack.body' : 'harnesses.switchBack.bodyKettu', {
          name,
          version: to,
        })}
      </Notice>
    )
  }
  if (status.update && !skipped) {
    const adapter = adapterOnlyUpdate(status)
    // A release from the registry is the harness itself, at the version the registry lists.
    const cli = status.release ? status.update.adapterVersion : status.update.cliVersion
    return (
      <Notice
        variant="info"
        icon={<Icon icon={Download04Icon} size={16} />}
        title={
          adapter
            ? t('agents.update.noticeTitleAdapterOnly', {
                package: adapter.name,
                version: status.update.adapterVersion,
              })
            : cli && cli !== version
              ? t('agents.update.noticeTitle', { name, version: cli })
              : t('agents.update.noticeTitleAdapter', { name })
        }
        action={
          <HarnessUpdateAvailableLink
            hostId={hostId}
            agentId={status.id}
            version={cli ?? status.update.adapterVersion}
          />
        }
      >
        {adapter
          ? t(
              status.package?.isSdk
                ? 'agents.update.noticeBodySdkOnly'
                : 'agents.update.noticeBodyAdapterOnly',
              {
                package: adapter.name,
                current: adapter.version,
                command: status.cli?.command ?? '',
                name,
              },
            )
          : t('agents.update.noticeBody', {
              current: status.release?.version ?? version ?? status.package?.version ?? '',
              name,
            })}
      </Notice>
    )
  }
  if (updated && !doneSeen) {
    return (
      <Notice
        variant="success"
        title={t('agents.update.doneTitle', { name })}
        action={<DismissButton onClick={() => setDoneSeen(true)} />}
      >
        {t('agents.update.doneBody', { name })}
      </Notice>
    )
  }
  return null
}

/** A failed install or update: why, its log, and retry (install) or open Updates (update). */
function FailedTaskNotice({ status, task }: { status: AgentStatus; task: AgentTask }) {
  const { hostId, useAgentsStore, useSettingsStore } = useHostScope()
  const { t } = useTranslation(['settings', 'common'])
  const updating = task.kind === 'update'
  return (
    <Notice
      variant="error"
      title={t(updating ? 'agents.update.failedTitle' : 'agents.install.failedTitle')}
      action={<DismissButton onClick={() => cancelTask(useAgentsStore, status.harnessId)} />}
      more={
        <>
          <TaskLog task={task} />
          <span className="k-end k-wrap">
            {updating ? (
              <SetButton
                onClick={() =>
                  openFleetUpdatesSettings({ focusRow: fleetHarnessRowId(hostId, status.id) })
                }
              >
                {t('hosts.goToUpdates')}
              </SetButton>
            ) : (
              <SetButton
                icon={<Icon icon={RefreshIcon} size={14} />}
                onClick={() =>
                  retryInstallTask(useAgentsStore, useSettingsStore, status.harnessId, task)
                }
              >
                {t('common:actions.retry')}
              </SetButton>
            )}
            <LogCopyButton task={task} />
          </span>
        </>
      }
    >
      {updating
        ? t('agents.update.failedBody')
        : task.error && <span data-selectable="">{task.error}</span>}
    </Notice>
  )
}

/** Why the harness cannot run when installing it would not help, the host's words and the fix. */
function ProblemNotice({ status, problem }: { status: AgentStatus; problem: HarnessProblem }) {
  const found = foundBinary(status)
  const gone = problem.reason.kind === 'cannot-run' && !!problem.reason.missing
  return (
    <Notice
      variant={problem.fix ? 'warning' : 'info'}
      title={problem.label}
      action={
        problem.fix && (
          <ProblemFixButton
            status={status}
            fix={problem.fix}
            variant={found ? 'secondary' : 'primary'}
          />
        )
      }
      more={found && <FoundProgram status={status} />}
    >
      <span data-selectable="">
        <WithCode text={gone ? problem.text : (status.detail ?? problem.text)} />
      </span>
    </Notice>
  )
}

/** Installing a harness: its program by a route in the dialog, or Kettu's package; then progress. */
function InstallNotice({ status, kind }: { status: AgentStatus; kind: InstallKind }) {
  const { api, hostId, useAgentsStore } = useHostScope()
  const { t } = useTranslation(['settings', 'common'])
  const [act, , error] = useAction()
  const task = status.task?.kind === 'install' ? status.task : null
  const name = status.harnessName
  if (task?.state === 'running' || status.state === 'installing') {
    const lines = task ? task.progress : status.progress
    return (
      <Notice
        variant="info"
        icon={<LoadingDots decorative className="size-4" />}
        title={t('agents.install.progressTitle', { name })}
        action={
          (task || status.package) && (
            <SetButton onClick={() => cancelTask(useAgentsStore, status.harnessId)}>
              {t('agents.install.cancel')}
            </SetButton>
          )
        }
        more={lines.length > 0 && <Log lines={lines} />}
      >
        {lines.at(-1) ?? task?.command}
      </Notice>
    )
  }
  if (task?.state === 'failed') return <FailedTaskNotice status={status} task={task} />
  if (kind === 'package') {
    // The SDK installs itself on first use beside the user's CLI; nothing waits on the user.
    if (status.package?.isSdk) return null
    return (
      <Notice
        variant="info"
        icon={<Icon icon={Download04Icon} size={16} />}
        title={t('agents.install.title', { name })}
        action={
          <SetButton variant="primary" onClick={() => void openInstall(status.harnessId, hostId)}>
            {t('harnesses.install.open')}
          </SetButton>
        }
      >
        {t('agents.install.adapterBody', { package: status.package?.name ?? '', name })}
      </Notice>
    )
  }
  return (
    <Notice
      variant="info"
      icon={<Icon icon={Download04Icon} size={16} />}
      title={t('agents.install.title', { name })}
      action={
        <SetButton variant="primary" onClick={() => void openInstall(status.harnessId, hostId)}>
          {t('harnesses.install.open')}
        </SetButton>
      }
      more={
        (status.program ?? status.binaryCommand) && (
          <span className="k-end">
            <button
              type="button"
              className="k-link"
              onClick={() => act(() => api.dialogs.chooseAgentBinary(status.harnessId))}
            >
              {t('agents.install.elsewhere')}
            </button>
            <ControlError error={error} />
          </span>
        )
      }
    >
      {status.cli
        ? t('harnesses.install.cliBody', { name, command: status.cli.command })
        : t('agents.install.body')}
    </Notice>
  )
}

/** The versions an npm range covers, as the page says them: `~0.2.2` is 0.2.x. */
function rangeText(t: SettingsT, range: string): string {
  const branches = range
    .split(/\s*\|\|\s*/)
    .map((part) => part.trim())
    .filter(Boolean)
  if (branches.length > 1) return branches.map((part) => rangeText(t, part)).join(' / ')
  const tilde = /^~(\d+)\.(\d+)\.\S+$/.exec(range)
  if (tilde) return `${tilde[1]}.${tilde[2]}.x`
  const from = /^>=\s*(\S+)$/.exec(range)
  return from ? t('harnesses.unused.from', { version: from[1] }) : range
}

/** Why the user's own program found for the harness does not run, and what runs instead. */
function unusedNote(t: SettingsT, status: AgentStatus): string | null {
  const unused = status.unusedProgram
  if (!unused) return null
  const { command, version } = unused
  const why =
    unused.why.kind === 'range'
      ? t('harnesses.unused.range', {
          command,
          version: version ?? '',
          range: rangeText(t, unused.why.range),
        })
      : unused.why.kind === 'manifest'
        ? t('harnesses.unused.manifest', { command, version: version ?? '' })
        : unused.why.detail
  const pkg = status.package
  const instead = pkg?.installed
    ? t('harnesses.unused.kettuRuns', { version: pkg.version })
    : t('harnesses.unused.install', { name: status.harnessName })
  return `${why} ${instead}`
}

/**
 * The program that runs: the user's own CLI or binary, with its version and how it was installed,
 * one picked in a dialog, or for a harness Kettu installs, its own copy and why the user's own
 * program found beside it does not run.
 */
function ProgramGroup({ status }: { status: AgentStatus }) {
  const { api, useSettingsStore } = useHostScope()
  const { t } = useTranslation('settings')
  const override = useSettingsStore((s) => s.settings.agents[status.harnessId]?.binaryPath)
  const [act, , error] = useAction()
  // Older hosts name only a binary harness's program.
  const program =
    status.program ??
    (status.binaryCommand ? { command: status.binaryCommand, onPath: true } : null)
  const installed = status.cli?.installed ?? null
  const command = status.cli?.command ?? program?.command
  if (!command) return null
  const unused = status.unusedProgram ?? null
  // Kettu's own copy runs, since none of the user's runs in its place.
  const kettuInstalls = (!!status.package && !status.package.isSdk) || program?.onPath === false
  const kettuCopy = kettuInstalls && !status.cli && !override
  const version = unused && kettuCopy ? unused.version : harnessVersion(status)
  const method = status.cli?.method ?? null
  // A picked program that an app's update moved shows where it is now.
  const moved = status.movedBinary
  const chosen = override && moved?.from === override ? moved.to : override
  const path = chosen ?? installed?.path ?? status.binaryPath ?? unused?.path ?? null
  const problem = installed?.problem
  const note = installed?.variable
    ? t('agents.setBy', { env: installed.variable })
    : problem?.kind === 'unsupported'
      ? t(
          problem.reason === 'windows-shim'
            ? 'agents.cli.unsupportedWindowsShim'
            : 'agents.cli.unsupported',
          { command },
        )
      : problem?.kind === 'failed'
        ? problem.reason
        : kettuCopy && unused
          ? unusedNote(t, status)
          : !path && program?.onPath !== false
            ? t('agents.cli.notFound', { command })
            : null
  return (
    <section className="k-group" aria-label={t('agents.program')}>
      <GroupLabel group={{ id: 'program', label: t('agents.program') }} />
      <RowGroup>
        <ConfigFrame
          name={t('harnesses.programName', { command })}
          description={
            override
              ? t('harnesses.programChosen')
              : method
                ? t('harnesses.installedWith', { method: methodName(t, method) })
                : status.package?.isSdk
                  ? t('harnesses.programSdk')
                  : kettuCopy
                    ? t(unused ? 'harnesses.programUnused' : 'harnesses.programKettuCopy')
                    : status.release
                      ? t('harnesses.programKettu')
                      : t('harnesses.programOwn')
          }
          control={
            program && (
              <>
                <ControlError error={error} />
                {override && (
                  <SetButton
                    variant="ghost"
                    onClick={() =>
                      act(() =>
                        useSettingsStore
                          .getState()
                          .update({ agents: { [status.harnessId]: { binaryPath: null } } }),
                      )
                    }
                  >
                    {t('agents.reset')}
                  </SetButton>
                )}
                <SetButton
                  onClick={() => act(() => api.dialogs.chooseAgentBinary(status.harnessId))}
                >
                  {t('agents.chooseBinary')}
                </SetButton>
              </>
            )
          }
        >
          {path ? (
            <PathLine path={path} actions={<PathActions path={path} />}>
              {version && <span className="k-mono k-muted">{version}</span>}
            </PathLine>
          ) : (
            program?.onPath !== false &&
            !kettuCopy && <span className="k-muted">{t('agents.programOnPath', { command })}</span>
          )}
          {note && (
            <span className="k-muted" data-selectable="">
              {note}
            </span>
          )}
        </ConfigFrame>
      </RowGroup>
    </section>
  )
}

/** Kettu's own package for the harness: Claude Code's SDK or an ACP adapter, and its updates. */
function PackageGroup({ status }: { status: AgentStatus }) {
  const { hostId } = useHostScope()
  const { t } = useTranslation('settings')
  const pkg = status.package
  if (!pkg) return null
  const range = `${pkg.version.split('.').slice(0, 2).join('.')}.x`
  return (
    <section className="k-group" aria-label={t('harnesses.packageGroup')}>
      <GroupLabel group={{ id: 'package', label: t('harnesses.packageGroup') }} />
      <RowGroup>
        <RowFrame
          text={
            <RowText
              name={
                <span className="k-mono" data-selectable="">
                  {pkg.name}
                </span>
              }
              description={
                pkg.installed
                  ? t(pkg.isSdk ? 'harnesses.sdkLine' : 'harnesses.adapterLine', {
                      version: pkg.version,
                    })
                  : t(pkg.isSdk ? 'agents.installsOnFirstUse' : 'harnesses.groups.notInstalled')
              }
            />
          }
        >
          {status.update && (
            <HarnessUpdateAvailableLink
              hostId={hostId}
              agentId={status.id}
              version={status.update.adapterVersion}
            />
          )}
        </RowFrame>
        {pkg.isSdk && status.automatic && <AutomaticUpdatesRow status={status} />}
      </RowGroup>
      <p className="ui-sg-hint">
        {pkg.isSdk
          ? t('harnesses.sdkNote', { name: status.harnessName, range })
          : status.harnessId === 'deepseek'
            ? t('harnesses.programNote', { name: status.harnessName })
            : t('harnesses.adapterNote', { name: status.harnessName })}
      </p>
    </section>
  )
}

/** The agents that use the harness; they are added and changed in Settings > Agents. */
function AgentsGroup({ status }: { status: AgentStatus }) {
  const { useAgentsStore } = useHostScope()
  const { t } = useTranslation('settings')
  const agents = useAgentsStore(
    useShallow((s) =>
      usableAgents(s.order, s.byId)
        .filter((a) => a.harnessId === status.harnessId)
        .map((a) => a.name),
    ),
  )
  return (
    <section className="k-group" aria-label={t('sections.agents')}>
      <GroupLabel group={{ id: 'agents', label: t('sections.agents') }} />
      <RowGroup>
        <RowFrame
          text={
            <RowText
              name={t('harnesses.usedBy')}
              description={agents.join(t('harnesses.listSeparator'))}
            />
          }
        >
          <SetButton onClick={() => openAgentSettings(null)}>
            {t('harnesses.manageAgents')}
          </SetButton>
        </RowFrame>
      </RowGroup>
    </section>
  )
}

/** The switch for looking for agents' newer versions, and the check by hand, which works either way. */
export function AgentUpdateChecks({ text }: { text: ReactNode }) {
  const { useAgentsStore, useSettingsStore } = useHostScope()
  const { t } = useTranslation(['settings', 'updates'])
  const [apply, error] = useApply()
  const on = useSettingsStore((s) => s.settings.updates.checkAgents !== false)
  const check = useAgentsStore((s) => s.updateCheck)
  const count = useAgentsStore(
    (s) =>
      harnessStatuses(s.order, s.byId).filter(
        (h) =>
          (h.update || h.cli?.update || h.cli?.newerVersion) && skippedAgentVersion(h) === null,
      ).length,
  )
  const skipped = useAgentsStore(
    (s) => harnessStatuses(s.order, s.byId).filter((h) => skippedAgentVersion(h) !== null).length,
  )
  return (
    <>
      <div className="k-line">
        {text}
        <span className="ui-sg-control">
          <SettingSwitch
            label={t('harnesses.checkUpdates.name')}
            checked={on}
            onChange={(next) => {
              // Off hides what the last check found, which would then read as all up to date.
              if (!check.running) {
                useAgentsStore.setState({
                  updateCheck: { running: false, finishedAt: null, error: null },
                })
              }
              apply({ updates: { checkAgents: next } })
            }}
          />
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <SetButton
          loading={check.running}
          onClick={() => void useAgentsStore.getState().checkUpdates()}
        >
          {t('agents.update.check')}
        </SetButton>
        {check.finishedAt !== null && (
          <span className="k-muted" role="status">
            {count > 0
              ? t('agents.update.justChecked', { count })
              : skipped > 0
                ? t('updates:fleet.harnessesSkipped', { count: skipped })
                : t('agents.update.allCurrent')}
          </span>
        )}
        <ControlError error={error ?? check.error} />
      </div>
    </>
  )
}

/** Footer for Settings > Harnesses: refreshes local detection on open alongside environment info. */
export function HarnessesFooter() {
  useHarnessCheck()
  return <EnvironmentFooter />
}

export function EnvironmentFooter() {
  const { useAgentsStore } = useHostScope()
  const { t } = useTranslation('settings')
  const environment = useAgentsStore((s) => s.environment)
  const now = useNow()
  const refresh = useRefresh()
  const [error, setError] = useState<string | null>(null)
  const source = environment?.source
  const text = environmentText(t, environment, now)
  return (
    <div data-setting-row="environment" className="k-row k-env">
      <FlashMark id="environment" />
      <p className="ui-sg-hint k-env__line">
        {(!environment || source === 'pending') && <LoadingDots decorative className="size-3" />}
        {source === 'fallback' && (
          <span className="k-warn">
            <Icon icon={Alert02Icon} size={14} />
          </span>
        )}
        <span>
          {text}{' '}
          <button
            type="button"
            className="k-link"
            disabled={refresh.phase === 'turning'}
            onClick={() => {
              setError(null)
              void refresh
                .run(() => useAgentsStore.getState().reloadEnvironment())
                .catch((e: unknown) => setError(errorMessage(e)))
            }}
          >
            {t('agents.environment.reload')}
          </button>
        </span>
      </p>
      {environment?.warning && <p className="ui-sg-hint">{environment.warning}</p>}
      {error && (
        <p className="ui-sg-hint k-error" data-wrap="">
          {error}
        </p>
      )}
    </div>
  )
}
