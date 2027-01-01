// Pure host-scoping, draft isolation, host-switch transition, and pre-submit validation helpers
// for the New routine form. Keeps project, agent, option values, read roots, and Bot assignment
// strictly aligned with the target host across window host switches and draft restores.

import { keptRunsOf, type KeptRuns } from '@shared/kept-runs'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import type { RoutineDelivery } from '@shared/routine-delivery'
import type { RoutineSendMode } from '@shared/routine-target'
import {
  DEFAULT_KEPT_RUN_SESSIONS,
  DEFAULT_SCHEDULE,
  DEFAULT_SCOPE,
  DEFAULT_TIME_LIMIT,
  type PermissionScope,
  type RoutineDraft,
  type RoutineOption,
  type Schedule,
  type TimeLimitMinutes,
} from '@shared/routines'
import { validateSchedule, type ScheduleProblem } from '@shared/schedule'
import type { AgentId } from '@shared/thread'

const HOST_PREFIX = 'kettu-host:'
const HOST_QUALIFIED = /^kettu-host:([0-9a-f]{32}):([\s\S]*\S[\s\S]*)$/

export type NewRoutineOptionValues = Record<string, string | boolean>

/** Host scope of a New routine page: `'all'` (every host), `'local'` (this computer), or `'host:<id>'`. */
export type NewRoutineHostScope = 'all' | 'local' | `host:${string}`

export interface NewRoutineDraftKeyInput {
  /** Window host filter (`undefined` = all hosts, `null` = this computer, `string` = remote host id). */
  fixedHost: string | null | undefined
  example?: string | null
  duplicateSourceId?: string | null
  botId?: string | null
  projectPath?: string | null
  /** The session a "Routine here" entry binds the new Routine to. */
  targetSessionId?: string | null
}

/** Editable form state of New routine together with its resolved target host id. */
export interface NewRoutineFormState {
  /** Effective target host id (`null` for this computer, or remote host id). */
  hostId: string | null
  name: string
  prompt: string
  projectPath: string | null
  projectChosen: boolean
  agentId: AgentId | null
  userPickedAgent: boolean
  values: NewRoutineOptionValues
  timeLimit: TimeLimitMinutes
  kept: KeptRuns
  scope: PermissionScope
  readRoots: string[]
  permissionMode: WorkflowPermissionMode | null
  allowSubsessions: boolean
  botId: string | null
  /** The picked chat of that Bot, set by a call of its own once the Routine is made. */
  deliverTo?: RoutineDelivery | null
  schedule: Schedule
  /** The session its runs go into; null or omitted for a session of their own each time. */
  targetSessionId?: string | null
  sendMode?: RoutineSendMode
}

/** Unsaved New routine form draft stored in memory, isolated per host scope and entry variant. */
export interface NewRoutineFormDraft extends NewRoutineFormState {
  key: string
  /** Window host scope under which this draft was authored (`'all'`, `'local'`, or `'host:<id>'`). */
  hostScope: NewRoutineHostScope
}

export interface NewRoutineInitialSeed {
  name: string
  prompt: string
  scope: PermissionScope
  schedule: Schedule
}

export interface NewRoutineDuplicateSource {
  sourceId: string
  hostId: string | null
  draft: RoutineDraft
}

export type AgentAvailability = boolean | 'unknown'

export interface NewRoutineResolveContext {
  /** Window host filter (`undefined` = all hosts, `null` = this computer, `string` = remote host id). */
  fixedHost: string | null | undefined
  /** Saved draft for this scope key, if any. */
  savedDraft: NewRoutineFormDraft | null
  /** Optional example template seed. */
  seed?: NewRoutineInitialSeed | null
  /** Optional duplicate source routine. */
  copy?: NewRoutineDuplicateSource | null
  /** Optional pre-bound Bot id from route params. */
  bot?: string | null
  /** Optional explicit project path from a project-level "New routine" entry. */
  projectPath?: string | null
  /** Preferred project paths (e.g. active session, selected sidebar project) when initializing fresh. */
  preferredProjectPaths?: readonly (string | null | undefined)[]
  /** Known project paths in the window, used to validate `preferredProjectPaths`. */
  knownProjectPaths?: ReadonlySet<string>
  /** Reads the default agent for `hostId`. */
  resolveDefaultAgent: (hostId: string | null) => AgentId | null
  /** Reads initial option values for `(agentId, hostId)`. */
  resolveInitialValues: (agentId: AgentId | null, hostId: string | null) => NewRoutineOptionValues
  /**
   * Checks whether `agentId` is available/startable on `hostId`:
   * - `true`: host's agent list is loaded and `agentId` is startable
   * - `false`: host's agent list is loaded and `agentId` is unavailable
   * - `'unknown'`: host's agent list has not loaded yet
   */
  checkAgentAvailability?: (agentId: AgentId, hostId: string | null) => AgentAvailability
  /** Resolves a Bot id's home host (`null` for this computer, or remote host id). */
  resolveBotHome?: (botId: string) => string | null
  /** Optional check that a remote host id is still known/paired (relevant in `'all'` mode). */
  isHostKnown?: (hostId: string) => boolean
  /** Extracts the host id from a project path (defaults to `hostOfRoutinePath`). */
  hostOfPath?: (path: string) => string | null
  /**
   * The host of a session a Routine may be bound to (`null` for this computer); `undefined` when
   * the window does not list it or it takes no Routine's runs. A draft's binding needs it.
   */
  targetHostOf?: (sessionId: string) => string | null | undefined
}

export interface NewRoutineResolvedForm {
  hostScope: NewRoutineHostScope
  form: NewRoutineFormState
  /** True when `savedDraft` matched `hostScope` and was restored (possibly after filtering stale fields). */
  restored: boolean
}

export interface NewRoutineHostTransitionInput extends Omit<
  NewRoutineResolveContext,
  'fixedHost' | 'savedDraft'
> {
  prevFixedHost: string | null | undefined
  nextFixedHost: string | null | undefined
  example?: string | null
  currentForm: NewRoutineFormState
  /** True when the current form has user edits or was restored from a saved draft. */
  dirty: boolean
  drafts: Readonly<Record<string, NewRoutineFormDraft>>
}

export interface NewRoutineHostTransitionResult {
  nextDrafts: Record<string, NewRoutineFormDraft>
  nextKey: string
  nextHostScope: NewRoutineHostScope
  nextForm: NewRoutineFormState
  restored: boolean
}

export type NewRoutineSubmitRejectReason =
  | 'host_scope_mismatch'
  | 'missing_project'
  | 'project_host_mismatch'
  | 'missing_agent'
  | 'agent_not_on_host'
  | 'bot_host_mismatch'
  | 'read_root_host_mismatch'
  | 'invalid_schedule'

export type NewRoutineSubmitValidationResult =
  | { ok: true; hostId: string | null }
  | { ok: false; reason: Exclude<NewRoutineSubmitRejectReason, 'invalid_schedule'> }
  | { ok: false; reason: 'invalid_schedule'; scheduleProblem: ScheduleProblem }

/** Deep-copies a schedule so editing a draft never mutates a source routine or stored draft. */
export function cloneRoutineSchedule(schedule: Schedule): Schedule {
  switch (schedule.kind) {
    case 'once':
      return {
        kind: 'once',
        at: schedule.at,
        ...(schedule.timeZone ? { timeZone: schedule.timeZone } : {}),
      }
    case 'every':
      return { kind: 'every', minutes: schedule.minutes, from: schedule.from }
    case 'weekly':
      return {
        kind: 'weekly',
        days: [...schedule.days],
        time: schedule.time,
        ...(schedule.timeZone ? { timeZone: schedule.timeZone } : {}),
      }
    case 'cron':
      return {
        kind: 'cron',
        expression: schedule.expression,
        ...(schedule.timeZone ? { timeZone: schedule.timeZone } : {}),
      }
  }
}

/** Whether `path` uses the `kettu-host:` prefix with an invalid host id or empty inner path. */
export function isMalformedQualifiedPath(path: string): boolean {
  return path.startsWith(HOST_PREFIX) && !HOST_QUALIFIED.test(path)
}

/** Extracts the remote host id from a `kettu-host:<id>:<path>` string, or `null` for local paths. */
export function hostOfRoutinePath(path: string): string | null {
  return path.startsWith(HOST_PREFIX) ? (HOST_QUALIFIED.exec(path)?.[1] ?? null) : null
}

/** Extracts the remote host id from a host-scoped Bot key, or `null` for bare/local Bot ids. */
export function hostOfRoutineBotId(botId: string): string | null {
  if (!botId.startsWith(HOST_PREFIX)) return null
  const sep = botId.indexOf(':', HOST_PREFIX.length)
  if (sep <= HOST_PREFIX.length || sep + 1 >= botId.length) return null
  return botId.slice(HOST_PREFIX.length, sep)
}

/** Whether `projectPath` belongs to `targetHostId` (`null` for this computer, or remote host id). */
export function isProjectPathOnHost(
  projectPath: string,
  targetHostId: string | null,
  hostOfPath: (path: string) => string | null = hostOfRoutinePath,
): boolean {
  if (isMalformedQualifiedPath(projectPath)) return false
  return hostOfPath(projectPath) === targetHostId
}

/**
 * Whether `projectPath` is permitted under `fixedHost`:
 * - When `fixedHost === undefined` (all hosts), any well-formed path (or `null`) is allowed.
 * - When `fixedHost !== undefined`, `projectPath` must be `null` or belong to `fixedHost`.
 */
export function isProjectPathAllowedInScope(
  projectPath: string | null,
  fixedHost: string | null | undefined,
  hostOfPath: (path: string) => string | null = hostOfRoutinePath,
  isHostKnown?: (hostId: string) => boolean,
): boolean {
  if (projectPath === null) return true
  if (isMalformedQualifiedPath(projectPath)) return false
  const pathHost = hostOfPath(projectPath)
  if (fixedHost !== undefined) return pathHost === fixedHost
  if (pathHost !== null && isHostKnown && !isHostKnown(pathHost)) return false
  return true
}

/** Canonical host scope token for a New routine page. */
export function newRoutineHostScope(fixedHost: string | null | undefined): NewRoutineHostScope {
  if (fixedHost === undefined) return 'all'
  if (fixedHost === null) return 'local'
  return `host:${fixedHost}`
}

/** Collision-free draft key scoped by window host filter and New routine entry variant. */
export function newRoutineDraftKey({
  fixedHost,
  example = null,
  duplicateSourceId = null,
  botId = null,
  projectPath = null,
  targetSessionId = null,
}: NewRoutineDraftKeyInput): string {
  const scopeSegment =
    fixedHost === undefined
      ? 'all'
      : fixedHost === null
        ? 'local'
        : `host:${encodeURIComponent(fixedHost)}`
  const base = [
    'new',
    scopeSegment,
    encodeURIComponent(example ?? ''),
    encodeURIComponent(duplicateSourceId ?? ''),
    encodeURIComponent(botId ?? ''),
  ].join(':')
  const keyed = projectPath ? `${base}:${encodeURIComponent(projectPath)}` : base
  return targetSessionId ? `${keyed}:to:${encodeURIComponent(targetSessionId)}` : keyed
}

/**
 * Resolves the target host id for a New routine form and reports whether a non-null `projectPath`
 * disagrees with `fixedHost` (or is malformed), preventing silent cross-host submission.
 */
export function resolveNewRoutineTargetHost(input: {
  fixedHost: string | null | undefined
  projectPath: string | null
  defaultHostId: string | null
  hostOfPath?: (path: string) => string | null
}): { hostId: string | null; projectHostMismatch: boolean } {
  const { fixedHost, projectPath, defaultHostId, hostOfPath = hostOfRoutinePath } = input
  if (projectPath !== null && isMalformedQualifiedPath(projectPath)) {
    return {
      hostId: fixedHost !== undefined ? fixedHost : defaultHostId,
      projectHostMismatch: true,
    }
  }
  const pathHost = projectPath === null ? null : hostOfPath(projectPath)
  if (fixedHost !== undefined) {
    return {
      hostId: fixedHost,
      projectHostMismatch: projectPath !== null && pathHost !== fixedHost,
    }
  }
  return {
    hostId: projectPath === null ? defaultHostId : pathHost,
    projectHostMismatch: false,
  }
}

/** Reads a draft from `drafts` only when both its key and `hostScope` match the target scope. */
export function getScopedNewRoutineDraft(
  drafts: Readonly<Record<string, NewRoutineFormDraft>>,
  key: string,
  expectedHostScope: NewRoutineHostScope,
): NewRoutineFormDraft | null {
  if (!Object.hasOwn(drafts, key)) return null
  const draft = drafts[key]
  if (!draft || draft.key !== key || draft.hostScope !== expectedHostScope) return null
  return draft
}

/** Inserts or updates a host-scoped New routine draft by its key. */
export function putScopedNewRoutineDraft(
  drafts: Readonly<Record<string, NewRoutineFormDraft>>,
  draft: NewRoutineFormDraft,
): Record<string, NewRoutineFormDraft> {
  return { ...drafts, [draft.key]: draft }
}

function copyOptionValues(options: readonly RoutineOption[]): NewRoutineOptionValues {
  return Object.fromEntries(options.map((option) => [option.id, option.value]))
}

function isReadRootValidForHost(
  root: string,
  targetHostId: string | null,
  hostOfPath: (path: string) => string | null,
): boolean {
  if (!root.startsWith(HOST_PREFIX)) return true
  return isProjectPathOnHost(root, targetHostId, hostOfPath)
}

function sanitizeReadRoots(
  roots: readonly string[],
  targetHostId: string | null,
  hostOfPath: (path: string) => string | null,
): string[] {
  return roots.filter((root) => isReadRootValidForHost(root, targetHostId, hostOfPath))
}

/**
 * Resolves the initial New routine form state for `fixedHost`, restoring and validating
 * `savedDraft` when it belongs to the current host scope, or initializing cleanly from `copy`,
 * `seed`, `bot`, and preferred projects otherwise.
 */
/**
 * A restored draft's binding: kept only while its session is still listed, takes runs and is on
 * `hostId`, the host the draft resolved to (`undefined` when the draft's host no longer matches).
 */
function draftTarget(
  draft: NewRoutineFormState,
  hostId: string | null | undefined,
  context: Pick<NewRoutineResolveContext, 'targetHostOf'>,
): Pick<NewRoutineFormState, 'targetSessionId' | 'sendMode'> {
  const id = draft.targetSessionId
  if (!id || hostId === undefined || context.targetHostOf?.(id) !== hostId) return {}
  return { targetSessionId: id, ...(draft.sendMode === 'steer' ? { sendMode: 'steer' } : {}) }
}

export function resolveInitialNewRoutineForm(
  context: NewRoutineResolveContext,
): NewRoutineResolvedForm {
  const {
    fixedHost,
    savedDraft,
    seed = null,
    copy = null,
    bot = null,
    projectPath: initialProjectPath = null,
    preferredProjectPaths = [],
    knownProjectPaths,
    resolveDefaultAgent,
    resolveInitialValues,
    checkAgentAvailability = () => 'unknown',
    resolveBotHome = hostOfRoutineBotId,
    isHostKnown,
    hostOfPath = hostOfRoutinePath,
  } = context

  const hostScope = newRoutineHostScope(fixedHost)
  const fallbackCopyHost =
    copy && (copy.hostId === null || !isHostKnown || isHostKnown(copy.hostId)) ? copy.hostId : null
  const defaultHostId = fixedHost !== undefined ? fixedHost : fallbackCopyHost
  const scopedDraft = savedDraft && savedDraft.hostScope === hostScope ? savedDraft : null

  if (scopedDraft) {
    let projectPath: string | null
    let projectChosen: boolean
    let hostContextInvalid = false

    if (scopedDraft.projectPath !== null) {
      const pathAllowed = isProjectPathAllowedInScope(
        scopedDraft.projectPath,
        fixedHost,
        hostOfPath,
        isHostKnown,
      )
      const pathHost = pathAllowed ? hostOfPath(scopedDraft.projectPath) : null
      if (pathAllowed && scopedDraft.hostId === pathHost) {
        projectPath = scopedDraft.projectPath
        projectChosen = true
      } else {
        projectPath = null
        projectChosen = false
        hostContextInvalid = true
      }
    } else {
      const expectedNullHost = fixedHost !== undefined ? fixedHost : defaultHostId
      if (scopedDraft.hostId === expectedNullHost) {
        projectPath = null
        projectChosen = scopedDraft.projectChosen
      } else {
        projectPath = null
        projectChosen = false
        hostContextInvalid = true
      }
    }

    const { hostId } = resolveNewRoutineTargetHost({
      fixedHost,
      projectPath,
      defaultHostId,
      hostOfPath,
    })

    const draftHostMatches = !hostContextInvalid && scopedDraft.hostId === hostId

    let agentId: AgentId | null
    let userPickedAgent: boolean
    let values: NewRoutineOptionValues

    if (!draftHostMatches) {
      agentId = resolveDefaultAgent(hostId)
      userPickedAgent = false
      values = resolveInitialValues(agentId, hostId)
    } else if (scopedDraft.agentId === null) {
      if (scopedDraft.userPickedAgent) {
        agentId = null
        userPickedAgent = true
        values = {}
      } else {
        agentId = resolveDefaultAgent(hostId)
        userPickedAgent = false
        values = resolveInitialValues(agentId, hostId)
      }
    } else if (checkAgentAvailability(scopedDraft.agentId, hostId) === false) {
      agentId = resolveDefaultAgent(hostId)
      userPickedAgent = false
      values = resolveInitialValues(agentId, hostId)
    } else {
      agentId = scopedDraft.agentId
      userPickedAgent = scopedDraft.userPickedAgent
      values = { ...scopedDraft.values }
    }

    const readRoots = draftHostMatches
      ? sanitizeReadRoots(scopedDraft.readRoots, hostId, hostOfPath)
      : []

    const botId =
      draftHostMatches && scopedDraft.botId !== null && resolveBotHome(scopedDraft.botId) === hostId
        ? scopedDraft.botId
        : null

    return {
      hostScope,
      restored: true,
      form: {
        hostId,
        name: scopedDraft.name,
        prompt: scopedDraft.prompt,
        projectPath,
        projectChosen,
        agentId,
        userPickedAgent,
        values,
        timeLimit: scopedDraft.timeLimit,
        kept: scopedDraft.kept,
        scope: { ...scopedDraft.scope },
        readRoots,
        permissionMode: scopedDraft.permissionMode,
        allowSubsessions: scopedDraft.allowSubsessions,
        botId,
        deliverTo: botId === null ? null : (scopedDraft.deliverTo ?? null),
        schedule: cloneRoutineSchedule(scopedDraft.schedule),
        ...draftTarget(
          scopedDraft,
          draftHostMatches && botId === null ? hostId : undefined,
          context,
        ),
      },
    }
  }

  let projectPath: string | null = null
  let projectChosen = false

  if (copy) {
    const sourcePath = copy.draft.projectPath
    if (sourcePath === null) {
      projectPath = null
      projectChosen = true
    } else if (isProjectPathAllowedInScope(sourcePath, fixedHost, hostOfPath, isHostKnown)) {
      projectPath = sourcePath
      projectChosen = true
    } else {
      projectPath = null
      projectChosen = false
    }
  } else if (
    initialProjectPath &&
    isProjectPathAllowedInScope(initialProjectPath, fixedHost, hostOfPath, isHostKnown)
  ) {
    projectPath = initialProjectPath
    projectChosen = true
  } else {
    for (const candidate of preferredProjectPaths) {
      if (!candidate) continue
      if (!isProjectPathAllowedInScope(candidate, fixedHost, hostOfPath, isHostKnown)) continue
      if (knownProjectPaths && !knownProjectPaths.has(candidate)) continue
      projectPath = candidate
      projectChosen = true
      break
    }
  }

  const { hostId } = resolveNewRoutineTargetHost({
    fixedHost,
    projectPath,
    defaultHostId,
    hostOfPath,
  })

  const copySameHost = copy !== null && copy.hostId === hostId
  const copyAgentAllowed =
    copySameHost && checkAgentAvailability(copy.draft.agentId, hostId) !== false

  const agentId: AgentId | null = copyAgentAllowed
    ? copy.draft.agentId
    : resolveDefaultAgent(hostId)
  const userPickedAgent = copyAgentAllowed
  const values: NewRoutineOptionValues = copyAgentAllowed
    ? copyOptionValues(copy.draft.options)
    : resolveInitialValues(agentId, hostId)

  const readRoots =
    copySameHost && copy.draft.readRoots
      ? sanitizeReadRoots(copy.draft.readRoots, hostId, hostOfPath)
      : []

  const botId = copy
    ? copySameHost && copy.draft.botId && resolveBotHome(copy.draft.botId) === hostId
      ? copy.draft.botId
      : null
    : bot && resolveBotHome(bot) === hostId
      ? bot
      : null

  return {
    hostScope,
    restored: false,
    form: {
      hostId,
      name: copy?.draft.name ?? seed?.name ?? '',
      prompt: copy?.draft.prompt ?? seed?.prompt ?? '',
      projectPath,
      projectChosen,
      agentId,
      userPickedAgent,
      values,
      timeLimit: copy?.draft.timeLimitMinutes ?? DEFAULT_TIME_LIMIT,
      kept: copy ? keptRunsOf(copy.draft) : DEFAULT_KEPT_RUN_SESSIONS,
      scope: copy ? { ...copy.draft.scope } : { ...(seed?.scope ?? DEFAULT_SCOPE) },
      readRoots,
      permissionMode: copy?.draft.permissionMode ?? null,
      allowSubsessions: copy?.draft.allowSubsessions === true,
      botId,
      schedule: cloneRoutineSchedule(
        copy ? copy.draft.trigger.schedule : (seed?.schedule ?? DEFAULT_SCHEDULE),
      ),
    },
  }
}

/**
 * Applies a project selection change inside New routine. Rejects any project outside `fixedHost`,
 * and resets host-bound agent, options, read roots, and Bot assignment when the effective host
 * changes (e.g. switching between hosts in `'all'` mode).
 */
export function applyNewRoutineProjectChange(input: {
  current: Pick<
    NewRoutineFormState,
    'hostId' | 'agentId' | 'userPickedAgent' | 'values' | 'readRoots' | 'botId'
  >
  fixedHost: string | null | undefined
  defaultHostId: string | null
  nextProjectPath: string | null
  resolveDefaultAgent: (hostId: string | null) => AgentId | null
  resolveInitialValues: (agentId: AgentId | null, hostId: string | null) => NewRoutineOptionValues
  isHostKnown?: (hostId: string) => boolean
  hostOfPath?: (path: string) => string | null
}): Pick<
  NewRoutineFormState,
  | 'hostId'
  | 'projectPath'
  | 'projectChosen'
  | 'agentId'
  | 'userPickedAgent'
  | 'values'
  | 'readRoots'
  | 'botId'
> | null {
  const {
    current,
    fixedHost,
    defaultHostId,
    nextProjectPath,
    resolveDefaultAgent,
    resolveInitialValues,
    isHostKnown,
    hostOfPath = hostOfRoutinePath,
  } = input
  if (!isProjectPathAllowedInScope(nextProjectPath, fixedHost, hostOfPath, isHostKnown)) {
    return null
  }
  const { hostId: nextHostId } = resolveNewRoutineTargetHost({
    fixedHost,
    projectPath: nextProjectPath,
    defaultHostId,
    hostOfPath,
  })
  if (nextHostId === current.hostId) {
    return {
      hostId: nextHostId,
      projectPath: nextProjectPath,
      projectChosen: true,
      agentId: current.agentId,
      userPickedAgent: current.userPickedAgent,
      values: current.values,
      readRoots: current.readRoots,
      botId: current.botId,
    }
  }
  const nextAgentId = resolveDefaultAgent(nextHostId)
  return {
    hostId: nextHostId,
    projectPath: nextProjectPath,
    projectChosen: true,
    agentId: nextAgentId,
    userPickedAgent: false,
    values: resolveInitialValues(nextAgentId, nextHostId),
    readRoots: [],
    botId: null,
  }
}

/**
 * Transitions the New routine form when the window's host filter (`fixedHost`) changes:
 * saves the outgoing host's dirty draft under its own scoped key, then restores the target host's
 * scoped draft (validated) or initializes a clean form for the target host.
 */
export function transitionNewRoutineHostScope(
  input: NewRoutineHostTransitionInput,
): NewRoutineHostTransitionResult {
  const {
    prevFixedHost,
    nextFixedHost,
    example = null,
    copy = null,
    bot = null,
    projectPath = null,
    currentForm,
    dirty,
    drafts,
    hostOfPath = hostOfRoutinePath,
    ...restContext
  } = input

  const prevHostScope = newRoutineHostScope(prevFixedHost)
  const prevKey = newRoutineDraftKey({
    fixedHost: prevFixedHost,
    example,
    duplicateSourceId: copy?.sourceId ?? null,
    botId: bot,
    projectPath,
  })

  const { projectHostMismatch: prevMismatch } = resolveNewRoutineTargetHost({
    fixedHost: prevFixedHost,
    projectPath: currentForm.projectPath,
    defaultHostId: prevFixedHost !== undefined ? prevFixedHost : (copy?.hostId ?? null),
    hostOfPath,
  })

  let nextDrafts = drafts as Record<string, NewRoutineFormDraft>
  if (dirty && !prevMismatch) {
    nextDrafts = putScopedNewRoutineDraft(nextDrafts, {
      ...currentForm,
      key: prevKey,
      hostScope: prevHostScope,
      values: { ...currentForm.values },
      scope: { ...currentForm.scope },
      readRoots: [...currentForm.readRoots],
      schedule: cloneRoutineSchedule(currentForm.schedule),
    })
  }

  const nextHostScope = newRoutineHostScope(nextFixedHost)
  const nextKey = newRoutineDraftKey({
    fixedHost: nextFixedHost,
    example,
    duplicateSourceId: copy?.sourceId ?? null,
    botId: bot,
    projectPath,
  })

  const savedTarget = getScopedNewRoutineDraft(nextDrafts, nextKey, nextHostScope)
  const resolved = resolveInitialNewRoutineForm({
    ...restContext,
    fixedHost: nextFixedHost,
    savedDraft: savedTarget,
    copy,
    bot,
    projectPath,
    hostOfPath,
  })

  return {
    nextDrafts,
    nextKey,
    nextHostScope,
    nextForm: resolved.form,
    restored: resolved.restored,
  }
}

/**
 * Validates that every host-scoped field of a New routine submission matches the resolved target
 * host and current window host scope before calling `routines.create`.
 */
export function validateNewRoutineSubmission(input: {
  /** Window host scope active when the form rendered. */
  fixedHost: string | null | undefined
  /** Live window host scope at the instant of submission (defaults to `fixedHost`). */
  liveFixedHost?: string | null | undefined
  projectPath: string | null
  projectChosen: boolean
  agentId: AgentId | null
  botId: string | null
  readRoots: readonly string[]
  defaultHostId: string | null
  /** Live schedule draft to re-validate at submission time (e.g. catching expired one-offs). */
  schedule?: Schedule
  /** Instant used to validate `schedule` (defaults to `Date.now()`). */
  now?: number
  /** Fallback IANA time zone when `schedule` carries no explicit `timeZone`. */
  scheduleTimeZone?: string
  checkAgentAvailability?: (agentId: AgentId, hostId: string | null) => AgentAvailability
  resolveBotHome?: (botId: string) => string | null
  isHostKnown?: (hostId: string) => boolean
  hostOfPath?: (path: string) => string | null
}): NewRoutineSubmitValidationResult {
  const {
    fixedHost,
    liveFixedHost = fixedHost,
    projectPath,
    projectChosen,
    agentId,
    botId,
    readRoots,
    defaultHostId,
    schedule,
    now,
    scheduleTimeZone,
    checkAgentAvailability = () => 'unknown',
    resolveBotHome = hostOfRoutineBotId,
    isHostKnown,
    hostOfPath = hostOfRoutinePath,
  } = input

  if (liveFixedHost !== fixedHost) {
    return { ok: false, reason: 'host_scope_mismatch' }
  }
  if (!projectChosen) {
    return { ok: false, reason: 'missing_project' }
  }
  const { hostId, projectHostMismatch } = resolveNewRoutineTargetHost({
    fixedHost,
    projectPath,
    defaultHostId,
    hostOfPath,
  })
  if (
    projectHostMismatch ||
    !isProjectPathAllowedInScope(projectPath, fixedHost, hostOfPath, isHostKnown)
  ) {
    return { ok: false, reason: 'project_host_mismatch' }
  }
  if (projectPath !== null && !isProjectPathOnHost(projectPath, hostId, hostOfPath)) {
    return { ok: false, reason: 'project_host_mismatch' }
  }
  if (hostId !== null && isHostKnown && !isHostKnown(hostId)) {
    return { ok: false, reason: 'project_host_mismatch' }
  }
  if (agentId === null) {
    return { ok: false, reason: 'missing_agent' }
  }
  if (checkAgentAvailability(agentId, hostId) === false) {
    return { ok: false, reason: 'agent_not_on_host' }
  }
  if (botId !== null && resolveBotHome(botId) !== hostId) {
    return { ok: false, reason: 'bot_host_mismatch' }
  }
  if (readRoots.some((root) => !isReadRootValidForHost(root, hostId, hostOfPath))) {
    return { ok: false, reason: 'read_root_host_mismatch' }
  }
  if (schedule !== undefined) {
    const scheduleProblem = validateSchedule(schedule, now ?? Date.now(), scheduleTimeZone)
    if (scheduleProblem !== null) {
      return { ok: false, reason: 'invalid_schedule', scheduleProblem }
    }
  }
  return { ok: true, hostId }
}
