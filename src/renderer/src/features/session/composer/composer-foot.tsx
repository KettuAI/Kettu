// The row under the composer: where the session works on the left, its speed, prompt cache, plan
// limits and context on the right. A theme may draw the whole row itself.

import { memo, useMemo, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { AgentAccount, PlanLimit, SessionSummary } from '@shared/agent-host'
import { changedFileCount } from '@shared/git'
import { displaySpeed } from '@shared/output-speed'
import { limitsForModel, selectActiveModelLimit } from '@shared/plan-limits'
import { authoritativeExpiry, cacheExpiry } from '@shared/prompt-cache'
import type { SwarmMemberInfo } from '@shared/swarm'
import type { ComponentData } from '@shared/theme-components/catalog'
import type { AgentId, ConfigOption } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { AgentMarkHost } from '@renderer/components/agents/agent-mark-host'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { BranchTrayLink } from '@renderer/features/git/git-status'
import { useCacheLeft, useCachePhase } from '@renderer/features/prompt-cache/cache-phase'
import { Glyph } from '@renderer/features/shell/glyph'
import { useHostLabel } from '@renderer/features/sidebar/host-label'
import { usageTone } from '@renderer/features/sidebar/plan-usage'
import { usePaneFocused } from '@renderer/features/split/pane-context'
import { opens, type ActiveComponent } from '@renderer/features/theme-components/active'
import { useThemeComponent, useThemeLayout } from '@renderer/features/theme-components/hooks'
import { useWindowBottom } from '@renderer/features/theme-components/window-bottom-slot'
import { Themed } from '@renderer/features/theme-components/themed'
import { limitShort } from '@renderer/lib/format'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { accountAgents, accountKey } from '@renderer/lib/plan-readings'
import { planTier } from '@renderer/lib/plan-tier'
import { useNow } from '@renderer/lib/use-now'
import { agentsOn, useAgentsStore, usePlanReadings } from '@renderer/stores/agents'
import { useGitStore } from '@renderer/stores/git'
import { useThreadsStore } from '@renderer/stores/threads'
import { openUsage } from '@renderer/stores/view'
import { useShownHostAgents } from '@renderer/stores/window-host'
import { WORKTREE_ICON } from '../worktree/worktree-icon'
import { WorktreeTrayTag } from '../worktree/worktree-tag'
import { TrayStyles } from './affect-styles'
import { SessionPlace } from './session-place'
import { SpeedButton } from './speed'
import { useTrayFold } from './tray-fold'
import { useSessionPlace } from './use-session-place'
import { useAgentNewestLimits, useComposerProviderLimits } from './use-agent-plan-limits'
import { CacheButton, ContextButton } from './usage'
import { contextTone, METER, useContextReading, useShownCacheHit } from './context-reading'

export interface ComposerFootProps {
  sessionId: string
  projectPath: string
  folder: string
  isBotMain: boolean
  swarmWorker?: SwarmMemberInfo
  agentWorktree: NonNullable<SessionSummary['agentWorktree']> | null
  shownError: string | null
  agentId: AgentId
  limitAgentId: AgentId | null
  agentName: string
  hostId: string | null
  config: readonly ConfigOption[]
  agentAccount: AgentAccount | null
  limitAgentAccount: AgentAccount | null
  activeRunning: boolean
  starting: boolean
  closed: boolean
  reports: boolean
  direct: boolean
  live: boolean
  estimates: boolean | undefined
  limitModel: ConfigOption | undefined
  activeProviderId: string | null
  providerLimitModel: ConfigOption | undefined
  model: string | null
  subagent: boolean
}

/** What the right side shows, read only here so that no reading re-renders the composer. */
function useReadings({
  sessionId,
  agentId,
  limitAgentId,
  hostId,
  config,
  agentAccount,
  limitAgentAccount,
  limitModel,
  activeProviderId,
  providerLimitModel,
}: ComposerFootProps) {
  const meters = useThreadsStore(
    useShallow((s) => {
      const session = s.replicas[sessionId]?.state?.session
      return {
        speed: session?.speed,
        lastRequest: session?.lastRequest,
        turnCache: session?.turnCache,
        usage: session?.usage ?? null,
        context: session?.context,
      }
    }),
  )
  const nativeLimits = useAgentNewestLimits(hostId, activeProviderId ? null : limitAgentId)
  const external = useComposerProviderLimits(hostId, activeProviderId, providerLimitModel)
  const limits = (activeProviderId ? external?.limits : nativeLimits) ?? NO_LIMITS
  const model = activeProviderId ? providerLimitModel : limitModel
  const holding = useMemo(() => limitsForModel(limits, model), [limits, model])
  const account: AgentAccount | null = !activeProviderId
    ? limitAgentAccount
    : external
      ? {
          kind: 'external',
          label: external.sourceTitle,
          email: null,
          ...(external.tier ? { tier: external.tier } : {}),
        }
      : null
  const cache = cacheExpiry({ agentId, config: [...config], usage: meters.usage }, agentAccount)
  return {
    ...meters,
    limits,
    holding,
    account,
    cache: cache?.expiresAt != null ? cache : null,
    externalSourceKey: activeProviderId ? (external?.sourceKey ?? null) : null,
  }
}
type Readings = ReturnType<typeof useReadings>

const NO_LIMITS: PlanLimit[] = []

const speedOf = (read: Readings) => ({ speed: read.speed })
const cacheOf = (read: Readings, foot: ComposerFootProps) => ({
  cache: read.cache,
  lastRequest: read.lastRequest,
  turnCache: read.turnCache,
  running: foot.activeRunning,
  used: read.usage?.used ?? 0,
})
const contextOf = (read: Readings, foot: ComposerFootProps) => ({
  sessionId: foot.sessionId,
  agentId: foot.agentId,
  limitAgentId: foot.activeProviderId ? null : foot.limitAgentId,
  externalSourceKey: read.externalSourceKey,
  agentName: foot.agentName,
  idle: !foot.activeRunning && !foot.starting,
  closed: foot.closed,
  reports: foot.reports,
  direct: foot.direct,
  live: foot.live,
  estimates: foot.estimates,
  usage: read.usage,
  lastRequest: read.lastRequest,
  context: read.context,
  limits: read.limits,
  holding: read.holding,
  account: read.account,
  model: foot.model,
  subagent: foot.subagent,
})

const ComposerMeters = memo(function ComposerMeters(foot: ComposerFootProps) {
  const read = useReadings(foot)
  return (
    <span className="kettu-tray__group kettu-tray__group--end">
      <SpeedButton {...speedOf(read)} />
      <CacheButton {...cacheOf(read, foot)} />
      <AgentMarkHost.Provider value={foot.hostId}>
        <ContextButton {...contextOf(read, foot)} />
      </AgentMarkHost.Provider>
    </span>
  )
})

function FootBranch({
  sessionId,
  folder,
  isBotMain,
  swarmWorker,
  agentWorktree,
}: ComposerFootProps): ReactNode {
  const { t } = useTranslation('session')
  if (!swarmWorker) {
    return isBotMain ? null : <BranchTrayLink projectPath={folder} sessionId={sessionId} />
  }
  if (agentWorktree?.branch) {
    return <WorktreeTrayTag worktree={{ path: agentWorktree.path, branch: agentWorktree.branch }} />
  }
  if (swarmWorker.workspaceMode === 'inherit') {
    return <BranchTrayLink projectPath={folder} sessionId={sessionId} />
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span className="ui-as-tray-link kettu-tray-link--branch" data-static="" />}
      >
        <Glyph icon={WORKTREE_ICON} size={13} />
        <span className="kettu-tray-link__text">
          {t(`swarm.workspace.${swarmWorker.workspaceMode}`)}
        </span>
      </TooltipTrigger>
      <TooltipContent>
        {agentWorktree ? (
          <span className="font-mono break-all">{hostPath(agentWorktree.path)}</span>
        ) : (
          t(`swarm.workspace.${swarmWorker.workspaceMode}`)
        )}
      </TooltipContent>
    </Tooltip>
  )
}

function KettuFoot(foot: ComposerFootProps) {
  const { shownError } = foot
  const trayRef = useTrayFold()
  return (
    <div ref={trayRef} className="ui-as-composer__tray kettu-tray kettu-tray--fold">
      <TrayStyles />
      <span className="kettu-tray__group">
        <SessionPlace sessionId={foot.sessionId} projectPath={foot.projectPath} />
        <FootBranch {...foot} />
      </span>
      {shownError && (
        <p className="kettu-tray__error" role="alert" title={shownError}>
          {shownError}
        </p>
      )}
      <ComposerMeters {...foot} />
    </div>
  )
}

const secondsUntil = (at: number | null | undefined, now: number): { resetsIn?: number } =>
  at && at > now ? { resetsIn: Math.round((at - now) / 1000) } : {}

const limitData = (limit: PlanLimit, now: number) => {
  const used = Math.min(100, Math.max(0, limit.usedPercent ?? 0))
  return {
    id: limit.window,
    label: limitShort(limit),
    used,
    left: 100 - used,
    level: METER[usageTone(limit)],
    reached: limit.state === 'reached',
    ...secondsUntil(limit.resetsAt, now),
    ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}),
  }
}

function useFootData(foot: ComposerFootProps, read: Readings): ComponentData<'composer.foot'> {
  const { sessionId, agentId, hostId } = foot
  const now = useNow()
  const place = useSessionPlace(sessionId, foot.projectPath)
  const hostName = useHostLabel(hostOfPath(foot.projectPath))
  const git = useGitStore((s) => s.status[foot.folder])
  const cache = authoritativeExpiry(read.cache)
  const phase = useCachePhase(cache)
  const left = useCacheLeft(cache?.expiresAt ?? null, (ms) => Math.ceil(ms / 1000), true)
  const context = useContextReading(sessionId, foot.closed, read.usage, read.context)
  const hit = useShownCacheHit(sessionId, read.lastRequest)
  const own = useAgentsStore((s) => agentsOn(s, hostId).byId[foot.limitAgentId ?? agentId])
  const accounts = accountAgents(useShownHostAgents(), usePlanReadings())
  const ownKey = own ? accountKey(own) : null

  const speed = read.speed && displaySpeed(read.speed)
  const known = read.holding.filter((limit) => limit.usedPercent !== null)
  const tightest =
    selectActiveModelLimit(read.holding, now) ??
    known.toSorted((a, b) => b.usedPercent! - a.usedPercent!)[0]
  const window = context.shown && !context.pending && context.shown.size > 0 ? context.shown : null
  const share = window ? window.used / window.size : 0
  return {
    ...(place.scratch ? {} : { project: place.label }),
    ...(hostOfPath(foot.projectPath) === null ? {} : { host: hostName }),
    ...(git?.head.branch
      ? {
          branch: {
            name: git.head.branch,
            changed: changedFileCount(git.changes),
            added: git.changes.insertions,
            removed: git.changes.deletions,
            ahead: git.upstream?.ahead ?? 0,
            behind: git.upstream?.behind ?? 0,
          },
        }
      : {}),
    ...(foot.shownError ? { error: foot.shownError } : {}),
    running: foot.activeRunning,
    ...(speed
      ? { speed: { rate: speed.rate, recent: read.speed!.recent.map((r) => r.rate) } }
      : {}),
    ...(cache && phase
      ? {
          cache: {
            state: phase,
            left: left ?? 0,
            ttl: Math.round(cache.ttl / 1000),
            tokens: read.usage?.used ?? 0,
          },
        }
      : {}),
    limits: known.map((limit) => limitData(limit, now)),
    ...(tightest ? { tightest: limitData(tightest, now) } : {}),
    ...(window
      ? {
          context: {
            used: window.used,
            size: window.size,
            percent: Math.round(share * 100),
            level: METER[contextTone(share)],
          },
        }
      : {}),
    ...(hit === null ? {} : { hit: Math.round(hit * 100) }),
    accounts: accounts
      .flatMap(({ agent, name, limits }) => {
        const limit = selectActiveModelLimit(limits, now) ?? limits[0]
        if (!limit || limit.usedPercent === null) return []
        const { used, left: rest, level, resetsIn } = limitData(limit, now)
        const plan = planTier(agent.account)
        return {
          name,
          agent: agent.harnessId,
          ...(plan ? { plan } : {}),
          current: own
            ? agent.id === own.id || (ownKey !== null && accountKey(agent) === ownKey)
            : false,
          used,
          left: rest,
          level,
          ...(resetsIn === undefined ? {} : { resetsIn }),
        }
      })
      .sort((a, b) => Number(b.current) - Number(a.current)),
  }
}

function ThemedFoot({
  of,
  foot,
}: {
  of: ActiveComponent<'composer.foot'>
  foot: ComposerFootProps
}) {
  const read = useReadings(foot)
  return (
    <>
      <TrayStyles />
      <Themed
        of={of}
        data={useFootData(foot, read)}
        actions={{
          usage: opens((trigger) => (
            <AgentMarkHost.Provider value={foot.hostId}>
              <ContextButton {...contextOf(read, foot)} trigger={trigger} />
            </AgentMarkHost.Provider>
          )),
          cache:
            read.cache &&
            opens((trigger) => <CacheButton {...cacheOf(read, foot)} trigger={trigger} />),
          speed:
            read.speed && opens((trigger) => <SpeedButton {...speedOf(read)} trigger={trigger} />),
          limits: openUsage,
        }}
        parts={{
          place: <SessionPlace sessionId={foot.sessionId} projectPath={foot.projectPath} />,
          branch: <FootBranch {...foot} />,
          agent: (size) => (
            <AgentMarkHost.Provider value={foot.hostId}>
              <AgentMark agent={foot.agentId} size={size ?? 14} />
            </AgentMarkHost.Provider>
          ),
        }}
        fallback={<KettuFoot {...foot} />}
      />
    </>
  )
}

export const ComposerFoot = memo(function ComposerFoot(foot: ComposerFootProps) {
  const themed = useThemeComponent('composer.foot')
  const layout = useThemeLayout('composer.foot')
  const focused = usePaneFocused()
  const bottom = useWindowBottom(focused && layout?.at === 'window.bottom' && layout.show !== false)
  if (layout?.show === false) return null
  const drawn = themed ? <ThemedFoot of={themed} foot={foot} /> : <KettuFoot {...foot} />
  if (layout?.at !== 'window.bottom') return drawn
  // One bar for the window: with several sessions side by side it follows the focused one.
  return bottom && createPortal(drawn, bottom)
})
