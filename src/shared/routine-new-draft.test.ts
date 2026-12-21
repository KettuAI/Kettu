import { describe, expect, it } from 'vitest'
import {
  DEFAULT_KEPT_RUN_SESSIONS,
  DEFAULT_SCHEDULE,
  DEFAULT_SCOPE,
  DEFAULT_TIME_LIMIT,
  type RoutineDraft,
} from '@shared/routines'
import type { AgentId } from '@shared/thread'
import {
  applyNewRoutineProjectChange,
  getScopedNewRoutineDraft,
  hostOfRoutineBotId,
  hostOfRoutinePath,
  isProjectPathAllowedInScope,
  isProjectPathOnHost,
  newRoutineDraftKey,
  newRoutineHostScope,
  pruneHostNewRoutineDrafts,
  putScopedNewRoutineDraft,
  removeScopedNewRoutineDraft,
  resolveInitialNewRoutineForm,
  resolveNewRoutineTargetHost,
  transitionNewRoutineHostScope,
  validateNewRoutineSubmission,
  type AgentAvailability,
  type NewRoutineDuplicateSource,
  type NewRoutineFormDraft,
  type NewRoutineFormState,
  type NewRoutineOptionValues,
} from './routine-new-draft'

const HOST_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const HOST_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const HOST_C = 'cccccccccccccccccccccccccccccccc'

const LOCAL_PROJ_1 = '/Users/dev/app-local'
const LOCAL_PROJ_2 = '/Users/dev/app-local-2'
const HOST_A_PROJ_1 = `kettu-host:${HOST_A}:/srv/alpha`
const HOST_A_PROJ_2 = `kettu-host:${HOST_A}:/srv/alpha-2`
const HOST_B_PROJ_1 = `kettu-host:${HOST_B}:/srv/beta`
const HOST_B_WIN_PROJ = `kettu-host:${HOST_B}:D:\\work\\beta`
const HOST_C_PROJ = `kettu-host:${HOST_C}:/srv/gamma`

const BOT_LOCAL = 'bot-local-1'
const BOT_A = `kettu-host:${HOST_A}:bot-a-1`
const BOT_B = `kettu-host:${HOST_B}:bot-b-1`

const DEFAULT_AGENT_BY_HOST: Record<string, AgentId | null> = {
  local: 'claude-code',
  [HOST_A]: 'claude-code',
  [HOST_B]: 'codex',
  [HOST_C]: 'opencode',
}

const AVAILABLE_AGENTS_BY_HOST: Record<string, readonly AgentId[]> = {
  local: ['claude-code', 'codex'],
  [HOST_A]: ['claude-code', 'claude-code~work'],
  [HOST_B]: ['codex', 'pi'],
  [HOST_C]: ['opencode'],
}

function hostKey(hostId: string | null): string {
  return hostId ?? 'local'
}

function resolveDefaultAgent(hostId: string | null): AgentId | null {
  return DEFAULT_AGENT_BY_HOST[hostKey(hostId)] ?? null
}

function resolveInitialValues(
  agentId: AgentId | null,
  hostId: string | null,
): NewRoutineOptionValues {
  if (!agentId) return {}
  return { model: `${hostKey(hostId)}:${agentId}:default` }
}

function checkAgentAvailability(agentId: AgentId, hostId: string | null): AgentAvailability {
  const list = AVAILABLE_AGENTS_BY_HOST[hostKey(hostId)]
  if (!list) return 'unknown'
  return list.includes(agentId)
}

function makeFormState(overrides: Partial<NewRoutineFormState> = {}): NewRoutineFormState {
  return {
    hostId: null,
    name: '',
    prompt: '',
    projectPath: null,
    projectChosen: false,
    agentId: 'claude-code',
    userPickedAgent: false,
    values: { model: 'local:claude-code:default' },
    timeLimit: DEFAULT_TIME_LIMIT,
    kept: DEFAULT_KEPT_RUN_SESSIONS,
    scope: { ...DEFAULT_SCOPE },
    readRoots: [],
    permissionMode: null,
    allowSubsessions: false,
    botId: null,
    schedule: { ...DEFAULT_SCHEDULE },
    ...overrides,
  }
}

function makeDraft(
  fixedHost: string | null | undefined,
  overrides: Partial<NewRoutineFormState> = {},
  keyExtras: {
    example?: string | null
    duplicateSourceId?: string | null
    botId?: string | null
  } = {},
): NewRoutineFormDraft {
  const key = newRoutineDraftKey({ fixedHost, ...keyExtras })
  return {
    ...makeFormState({ hostId: fixedHost ?? null, ...overrides }),
    key,
    hostScope: newRoutineHostScope(fixedHost),
  }
}

function makeDuplicate(
  hostId: string | null,
  draftOverrides: Partial<RoutineDraft> = {},
  sourceId = 'rtn-source-1',
): NewRoutineDuplicateSource {
  return {
    sourceId,
    hostId,
    draft: {
      name: 'Nightly audit (copy)',
      prompt: 'Run nightly checks and summarize failures.',
      agentId: hostId === HOST_B ? 'codex' : 'claude-code~work',
      projectPath: hostId === null ? LOCAL_PROJ_1 : `kettu-host:${hostId}:/srv/source`,
      readRoots: ['/var/log/audit'],
      botId: hostId === null ? BOT_LOCAL : `kettu-host:${hostId}:bot-a-1`,
      options: [
        { id: 'model', value: 'custom-model' },
        { id: 'effort', value: 'high' },
      ],
      trigger: {
        kind: 'schedule',
        schedule: { kind: 'weekly', days: [1, 3, 5], time: '09:30' },
      },
      scope: { level: 'edit', web: true },
      permissionMode: 'accept-edits',
      allowSubsessions: true,
      timeLimitMinutes: 30,
      keptRunSessions: 25,
      ...draftOverrides,
    },
  }
}

describe('routine-new-draft host keys and store isolation', () => {
  it('generates distinct collision-free draft keys per host scope and entry variant', () => {
    expect(newRoutineHostScope(undefined)).toBe('all')
    expect(newRoutineHostScope(null)).toBe('local')
    expect(newRoutineHostScope(HOST_A)).toBe(`host:${HOST_A}`)

    const keys = [
      newRoutineDraftKey({ fixedHost: undefined }),
      newRoutineDraftKey({ fixedHost: null }),
      newRoutineDraftKey({ fixedHost: HOST_A }),
      newRoutineDraftKey({ fixedHost: HOST_B }),
      newRoutineDraftKey({ fixedHost: HOST_A, example: 'morning' }),
      newRoutineDraftKey({ fixedHost: HOST_A, duplicateSourceId: 'rtn-1' }),
      newRoutineDraftKey({ fixedHost: HOST_A, botId: BOT_A }),
      newRoutineDraftKey({ fixedHost: HOST_B, botId: BOT_A }),
    ]
    expect(new Set(keys).size).toBe(keys.length)

    // Colon-delimited remote bot ids are encoded so segments never collide.
    expect(
      newRoutineDraftKey({ fixedHost: HOST_A, duplicateSourceId: 'a', botId: 'b:c' }),
    ).not.toBe(newRoutineDraftKey({ fixedHost: HOST_A, duplicateSourceId: 'a:b', botId: 'c' }))
  })

  it('stores, reads, clears, and prunes drafts isolated by host scope', () => {
    const draftLocal = makeDraft(null, {
      name: 'Local job',
      projectPath: LOCAL_PROJ_1,
      projectChosen: true,
    })
    const draftA = makeDraft(HOST_A, {
      name: 'Host A job',
      projectPath: HOST_A_PROJ_1,
      projectChosen: true,
    })
    const draftB = makeDraft(HOST_B, {
      name: 'Host B job',
      projectPath: HOST_B_PROJ_1,
      projectChosen: true,
    })
    const draftAllOnA = makeDraft(undefined, {
      hostId: HOST_A,
      name: 'All-mode job on A',
      projectPath: HOST_A_PROJ_2,
      projectChosen: true,
    })

    let drafts: Record<string, NewRoutineFormDraft> = {}
    drafts = putScopedNewRoutineDraft(drafts, draftLocal)
    drafts = putScopedNewRoutineDraft(drafts, draftA)
    drafts = putScopedNewRoutineDraft(drafts, draftB)
    drafts = putScopedNewRoutineDraft(drafts, draftAllOnA)

    expect(getScopedNewRoutineDraft(drafts, draftA.key, `host:${HOST_A}`)?.name).toBe('Host A job')
    expect(getScopedNewRoutineDraft(drafts, draftB.key, `host:${HOST_B}`)?.name).toBe('Host B job')
    expect(getScopedNewRoutineDraft(drafts, draftLocal.key, 'local')?.name).toBe('Local job')
    expect(getScopedNewRoutineDraft(drafts, draftAllOnA.key, 'all')?.name).toBe('All-mode job on A')

    // Rejects mismatched hostScope even when caller queries the exact map key.
    expect(getScopedNewRoutineDraft(drafts, draftA.key, `host:${HOST_B}`)).toBeNull()
    expect(getScopedNewRoutineDraft(drafts, draftA.key, 'local')).toBeNull()

    // Clearing one host's draft leaves other hosts intact.
    const afterRemoveB = removeScopedNewRoutineDraft(drafts, draftB.key)
    expect(getScopedNewRoutineDraft(afterRemoveB, draftB.key, `host:${HOST_B}`)).toBeNull()
    expect(getScopedNewRoutineDraft(afterRemoveB, draftA.key, `host:${HOST_A}`)?.name).toBe(
      'Host A job',
    )

    // Pruning an unpaired remote host drops both its own scoped draft and all-mode drafts pointing at it.
    const afterPruneA = pruneHostNewRoutineDrafts(drafts, HOST_A)
    expect(getScopedNewRoutineDraft(afterPruneA, draftA.key, `host:${HOST_A}`)).toBeNull()
    expect(getScopedNewRoutineDraft(afterPruneA, draftAllOnA.key, 'all')).toBeNull()
    expect(getScopedNewRoutineDraft(afterPruneA, draftLocal.key, 'local')?.name).toBe('Local job')
    expect(getScopedNewRoutineDraft(afterPruneA, draftB.key, `host:${HOST_B}`)?.name).toBe(
      'Host B job',
    )

    // Clearing without a key empties the whole map.
    expect(removeScopedNewRoutineDraft(drafts)).toEqual({})
  })
})

describe('routine-new-draft host path & target host resolution', () => {
  it('parses local, remote POSIX/Windows, and malformed paths accurately', () => {
    expect(hostOfRoutinePath(LOCAL_PROJ_1)).toBeNull()
    expect(hostOfRoutinePath('C:\\Users\\dev\\repo')).toBeNull()
    expect(hostOfRoutinePath(HOST_A_PROJ_1)).toBe(HOST_A)
    expect(hostOfRoutinePath(HOST_B_WIN_PROJ)).toBe(HOST_B)
    expect(hostOfRoutineBotId(BOT_LOCAL)).toBeNull()
    expect(hostOfRoutineBotId(BOT_A)).toBe(HOST_A)

    expect(isProjectPathOnHost(LOCAL_PROJ_1, null)).toBe(true)
    expect(isProjectPathOnHost(LOCAL_PROJ_1, HOST_A)).toBe(false)
    expect(isProjectPathOnHost(HOST_A_PROJ_1, HOST_A)).toBe(true)
    expect(isProjectPathOnHost(HOST_A_PROJ_1, HOST_B)).toBe(false)
    expect(isProjectPathOnHost('kettu-host:bad-id:/srv/repo', null)).toBe(false)
    expect(isProjectPathOnHost(`kettu-host:${HOST_A}:`, HOST_A)).toBe(false)
    expect(isProjectPathAllowedInScope(`kettu-host:${HOST_A}:   `, undefined)).toBe(false)
  })

  it('flags cross-host projectPath mismatch instead of silently pairing Host A path with Host B', () => {
    expect(
      resolveNewRoutineTargetHost({
        fixedHost: HOST_B,
        projectPath: HOST_A_PROJ_1,
        defaultHostId: HOST_B,
      }),
    ).toEqual({ hostId: HOST_B, projectHostMismatch: true })

    expect(
      resolveNewRoutineTargetHost({
        fixedHost: null,
        projectPath: HOST_A_PROJ_1,
        defaultHostId: null,
      }),
    ).toEqual({ hostId: null, projectHostMismatch: true })

    expect(
      resolveNewRoutineTargetHost({
        fixedHost: HOST_B,
        projectPath: HOST_B_PROJ_1,
        defaultHostId: HOST_B,
      }),
    ).toEqual({ hostId: HOST_B, projectHostMismatch: false })

    // In all-hosts mode, target host follows the chosen project or falls back to defaultHostId.
    expect(
      resolveNewRoutineTargetHost({
        fixedHost: undefined,
        projectPath: HOST_A_PROJ_1,
        defaultHostId: null,
      }),
    ).toEqual({ hostId: HOST_A, projectHostMismatch: false })
    expect(
      resolveNewRoutineTargetHost({
        fixedHost: undefined,
        projectPath: null,
        defaultHostId: HOST_B,
      }),
    ).toEqual({ hostId: HOST_B, projectHostMismatch: false })
  })
})

describe('routine-new-draft host switching while on New routine', () => {
  it('clears Host A project/agent/values/readRoots/botId when switching to Host B without a B draft, and restores A on return', () => {
    const formOnA = makeFormState({
      hostId: HOST_A,
      name: 'Host A backup',
      prompt: 'Check alpha repo',
      projectPath: HOST_A_PROJ_1,
      projectChosen: true,
      agentId: 'claude-code~work',
      userPickedAgent: true,
      values: { model: 'claude-opus-4', effort: 'high' },
      readRoots: ['/etc/alpha'],
      botId: BOT_A,
    })

    // Switch A -> B (no draft on B yet)
    const toB = transitionNewRoutineHostScope({
      prevFixedHost: HOST_A,
      nextFixedHost: HOST_B,
      currentForm: formOnA,
      dirty: true,
      drafts: {},
      preferredProjectPaths: [HOST_A_PROJ_1],
      knownProjectPaths: new Set([HOST_A_PROJ_1, HOST_B_PROJ_1]),
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })

    expect(toB.restored).toBe(false)
    expect(toB.nextHostScope).toBe(`host:${HOST_B}`)
    expect(toB.nextForm.hostId).toBe(HOST_B)
    expect(toB.nextForm.name).toBe('')
    expect(toB.nextForm.prompt).toBe('')
    expect(toB.nextForm.projectPath).toBeNull()
    expect(toB.nextForm.projectChosen).toBe(false)
    expect(toB.nextForm.agentId).toBe('codex')
    expect(toB.nextForm.userPickedAgent).toBe(false)
    expect(toB.nextForm.values).toEqual({ model: `${HOST_B}:codex:default` })
    expect(toB.nextForm.readRoots).toEqual([])
    expect(toB.nextForm.botId).toBeNull()

    // Author Host B's draft, then switch back B -> A and verify A is restored intact.
    const editedB: NewRoutineFormState = {
      ...toB.nextForm,
      name: 'Host B release',
      prompt: 'Build beta artifacts',
      projectPath: HOST_B_PROJ_1,
      projectChosen: true,
      agentId: 'pi',
      userPickedAgent: true,
      values: { model: 'pi-fast' },
      readRoots: ['/opt/beta'],
      botId: BOT_B,
    }

    const backToA = transitionNewRoutineHostScope({
      prevFixedHost: HOST_B,
      nextFixedHost: HOST_A,
      currentForm: editedB,
      dirty: true,
      drafts: toB.nextDrafts,
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })

    expect(backToA.restored).toBe(true)
    expect(backToA.nextForm.hostId).toBe(HOST_A)
    expect(backToA.nextForm.name).toBe('Host A backup')
    expect(backToA.nextForm.prompt).toBe('Check alpha repo')
    expect(backToA.nextForm.projectPath).toBe(HOST_A_PROJ_1)
    expect(backToA.nextForm.projectChosen).toBe(true)
    expect(backToA.nextForm.agentId).toBe('claude-code~work')
    expect(backToA.nextForm.userPickedAgent).toBe(true)
    expect(backToA.nextForm.values).toEqual({ model: 'claude-opus-4', effort: 'high' })
    expect(backToA.nextForm.readRoots).toEqual(['/etc/alpha'])
    expect(backToA.nextForm.botId).toBe(BOT_A)

    // Switch A -> B again and verify B's own draft is restored.
    const backToB = transitionNewRoutineHostScope({
      prevFixedHost: HOST_A,
      nextFixedHost: HOST_B,
      currentForm: backToA.nextForm,
      dirty: true,
      drafts: backToA.nextDrafts,
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })

    expect(backToB.restored).toBe(true)
    expect(backToB.nextForm.hostId).toBe(HOST_B)
    expect(backToB.nextForm.name).toBe('Host B release')
    expect(backToB.nextForm.projectPath).toBe(HOST_B_PROJ_1)
    expect(backToB.nextForm.agentId).toBe('pi')
    expect(backToB.nextForm.values).toEqual({ model: 'pi-fast' })
    expect(backToB.nextForm.botId).toBe(BOT_B)
  })

  it('does not pollute target host draft slots when switching away from an untouched form', () => {
    const untouchedA = makeFormState({
      hostId: HOST_A,
      projectPath: HOST_A_PROJ_1,
      projectChosen: true,
      agentId: 'claude-code',
    })
    const result = transitionNewRoutineHostScope({
      prevFixedHost: HOST_A,
      nextFixedHost: HOST_B,
      currentForm: untouchedA,
      dirty: false,
      drafts: {},
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })
    expect(result.nextDrafts).toEqual({})
  })
})

describe('routine-new-draft restore validation', () => {
  it('ignores a draft whose hostScope disagrees with fixedHost', () => {
    const draftA = makeDraft(HOST_A, {
      name: 'Leak attempt',
      prompt: 'Should not restore on B',
      projectPath: HOST_A_PROJ_1,
      projectChosen: true,
      agentId: 'claude-code~work',
      userPickedAgent: true,
      values: { model: 'opus' },
    })

    const resolved = resolveInitialNewRoutineForm({
      fixedHost: HOST_B,
      savedDraft: draftA,
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })

    expect(resolved.restored).toBe(false)
    expect(resolved.form.hostId).toBe(HOST_B)
    expect(resolved.form.name).toBe('')
    expect(resolved.form.projectPath).toBeNull()
    expect(resolved.form.projectChosen).toBe(false)
    expect(resolved.form.agentId).toBe('codex')
    expect(resolved.form.values).toEqual({ model: `${HOST_B}:codex:default` })
  })

  it('filters out a foreign projectPath and resets host-bound context when restoring a corrupted draft', () => {
    const poisonedB = makeDraft(HOST_B, {
      hostId: HOST_B,
      name: 'Keep name',
      prompt: 'Keep prompt',
      projectPath: HOST_A_PROJ_1,
      projectChosen: true,
      agentId: 'claude-code~work',
      userPickedAgent: true,
      values: { model: 'claude-opus-4' },
      readRoots: ['/etc/from-a'],
      botId: BOT_A,
    })

    const resolved = resolveInitialNewRoutineForm({
      fixedHost: HOST_B,
      savedDraft: poisonedB,
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })

    expect(resolved.restored).toBe(true)
    expect(resolved.form.hostId).toBe(HOST_B)
    expect(resolved.form.name).toBe('Keep name')
    expect(resolved.form.prompt).toBe('Keep prompt')
    expect(resolved.form.projectPath).toBeNull()
    expect(resolved.form.projectChosen).toBe(false)
    expect(resolved.form.agentId).toBe('codex')
    expect(resolved.form.userPickedAgent).toBe(false)
    expect(resolved.form.values).toEqual({ model: `${HOST_B}:codex:default` })
    expect(resolved.form.readRoots).toEqual([])
    expect(resolved.form.botId).toBeNull()
  })

  it('filters out an unavailable agentId on the target host while keeping a valid projectPath', () => {
    const draftB = makeDraft(HOST_B, {
      hostId: HOST_B,
      name: 'Valid B project',
      prompt: 'Check beta',
      projectPath: HOST_B_PROJ_1,
      projectChosen: true,
      agentId: 'claude-code~work', // exists on A, NOT on B
      userPickedAgent: true,
      values: { model: 'claude-opus-4', effort: 'max' },
      readRoots: ['/srv/beta/docs', HOST_A_PROJ_1],
      botId: BOT_A, // belongs to A, NOT B
    })

    const resolved = resolveInitialNewRoutineForm({
      fixedHost: HOST_B,
      savedDraft: draftB,
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })

    expect(resolved.restored).toBe(true)
    expect(resolved.form.projectPath).toBe(HOST_B_PROJ_1)
    expect(resolved.form.projectChosen).toBe(true)
    expect(resolved.form.agentId).toBe('codex')
    expect(resolved.form.userPickedAgent).toBe(false)
    expect(resolved.form.values).toEqual({ model: `${HOST_B}:codex:default` })
    expect(resolved.form.readRoots).toEqual(['/srv/beta/docs'])
    expect(resolved.form.botId).toBeNull()
  })

  it('preserves a same-host draft agent when the target host agent list is not loaded yet', () => {
    const draftB = makeDraft(HOST_B, {
      hostId: HOST_B,
      projectPath: HOST_B_PROJ_1,
      projectChosen: true,
      agentId: 'pi',
      userPickedAgent: true,
      values: { model: 'pi-pro' },
      botId: BOT_B,
    })

    const resolved = resolveInitialNewRoutineForm({
      fixedHost: HOST_B,
      savedDraft: draftB,
      resolveDefaultAgent: () => null,
      resolveInitialValues,
      checkAgentAvailability: () => 'unknown',
    })

    expect(resolved.form.agentId).toBe('pi')
    expect(resolved.form.userPickedAgent).toBe(true)
    expect(resolved.form.values).toEqual({ model: 'pi-pro' })
    expect(resolved.form.botId).toBe(BOT_B)
  })

  it('resets a No-project draft whose stored hostId disagrees with fixedHost', () => {
    const mismatchedNullDraft = makeDraft(HOST_B, {
      hostId: HOST_A,
      projectPath: null,
      projectChosen: true,
      agentId: 'claude-code~work',
      userPickedAgent: true,
      values: { model: 'opus' },
    })

    const resolved = resolveInitialNewRoutineForm({
      fixedHost: HOST_B,
      savedDraft: mismatchedNullDraft,
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })

    expect(resolved.form.hostId).toBe(HOST_B)
    expect(resolved.form.projectPath).toBeNull()
    expect(resolved.form.projectChosen).toBe(false)
    expect(resolved.form.agentId).toBe('codex')
    expect(resolved.form.values).toEqual({ model: `${HOST_B}:codex:default` })
  })
})

describe('routine-new-draft single-host and all-hosts compatibility', () => {
  it('supports single local host initialization, preferred project filtering, and restore', () => {
    const fresh = resolveInitialNewRoutineForm({
      fixedHost: null,
      savedDraft: null,
      preferredProjectPaths: [HOST_A_PROJ_1, LOCAL_PROJ_1],
      knownProjectPaths: new Set([HOST_A_PROJ_1, LOCAL_PROJ_1]),
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })

    expect(fresh.hostScope).toBe('local')
    expect(fresh.form.hostId).toBeNull()
    // Skips remote preferred project and selects the local one.
    expect(fresh.form.projectPath).toBe(LOCAL_PROJ_1)
    expect(fresh.form.projectChosen).toBe(true)
    expect(fresh.form.agentId).toBe('claude-code')
  })

  it('supports all-hosts mode with cross-host project changes and unpaired host filtering', () => {
    const allDraft = makeDraft(undefined, {
      hostId: HOST_A,
      name: 'Multi-host draft',
      prompt: 'Run on alpha',
      projectPath: HOST_A_PROJ_1,
      projectChosen: true,
      agentId: 'claude-code~work',
      userPickedAgent: true,
      values: { model: 'claude-sonnet' },
      readRoots: ['/srv/alpha/docs'],
      botId: BOT_A,
    })

    // Valid restore in all-hosts mode when HOST_A is known.
    const restored = resolveInitialNewRoutineForm({
      fixedHost: undefined,
      savedDraft: allDraft,
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
      isHostKnown: (id) => id === HOST_A || id === HOST_B,
    })
    expect(restored.restored).toBe(true)
    expect(restored.form.hostId).toBe(HOST_A)
    expect(restored.form.projectPath).toBe(HOST_A_PROJ_1)
    expect(restored.form.agentId).toBe('claude-code~work')

    // Switching project to another project on HOST_A keeps agent/values/readRoots/botId.
    const sameHostChange = applyNewRoutineProjectChange({
      current: restored.form,
      fixedHost: undefined,
      defaultHostId: null,
      nextProjectPath: HOST_A_PROJ_2,
      resolveDefaultAgent,
      resolveInitialValues,
    })
    expect(sameHostChange).toMatchObject({
      hostId: HOST_A,
      projectPath: HOST_A_PROJ_2,
      projectChosen: true,
      agentId: 'claude-code~work',
      userPickedAgent: true,
      values: { model: 'claude-sonnet' },
      readRoots: ['/srv/alpha/docs'],
      botId: BOT_A,
    })

    // Switching project from HOST_A to HOST_B in all-hosts mode resets host-bound fields.
    const crossHostChange = applyNewRoutineProjectChange({
      current: restored.form,
      fixedHost: undefined,
      defaultHostId: null,
      nextProjectPath: HOST_B_PROJ_1,
      resolveDefaultAgent,
      resolveInitialValues,
    })
    expect(crossHostChange).toMatchObject({
      hostId: HOST_B,
      projectPath: HOST_B_PROJ_1,
      projectChosen: true,
      agentId: 'codex',
      userPickedAgent: false,
      values: { model: `${HOST_B}:codex:default` },
      readRoots: [],
      botId: null,
    })

    // When pinned to a single host, picking another host's project is rejected.
    expect(
      applyNewRoutineProjectChange({
        current: makeFormState({ hostId: HOST_B }),
        fixedHost: HOST_B,
        defaultHostId: HOST_B,
        nextProjectPath: HOST_A_PROJ_1,
        resolveDefaultAgent,
        resolveInitialValues,
      }),
    ).toBeNull()

    // In all-hosts mode, restoring a draft whose remote host was unpaired resets host-bound fields.
    const afterUnpair = resolveInitialNewRoutineForm({
      fixedHost: undefined,
      savedDraft: allDraft,
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
      isHostKnown: (id) => id === HOST_B,
    })
    expect(afterUnpair.form.hostId).toBeNull()
    expect(afterUnpair.form.projectPath).toBeNull()
    expect(afterUnpair.form.projectChosen).toBe(false)
    expect(afterUnpair.form.agentId).toBe('claude-code')
    expect(afterUnpair.form.readRoots).toEqual([])
    expect(afterUnpair.form.botId).toBeNull()

    // Switching from all-hosts mode (targeting HOST_A) to single-host HOST_B clears A's context.
    const allToHostB = transitionNewRoutineHostScope({
      prevFixedHost: undefined,
      nextFixedHost: HOST_B,
      currentForm: restored.form,
      dirty: true,
      drafts: {},
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })
    expect(allToHostB.nextForm.hostId).toBe(HOST_B)
    expect(allToHostB.nextForm.projectPath).toBeNull()
    expect(allToHostB.nextForm.agentId).toBe('codex')
    expect(getScopedNewRoutineDraft(allToHostB.nextDrafts, allDraft.key, 'all')?.projectPath).toBe(
      HOST_A_PROJ_1,
    )
  })
})

describe('routine-new-draft copy (duplicate) mode', () => {
  it('preserves full configuration for same-host duplicate (single-host and all-hosts)', () => {
    const copyA = makeDuplicate(HOST_A)

    for (const fixedHost of [HOST_A, undefined] as const) {
      const resolved = resolveInitialNewRoutineForm({
        fixedHost,
        savedDraft: null,
        copy: copyA,
        resolveDefaultAgent,
        resolveInitialValues,
        checkAgentAvailability,
      })

      expect(resolved.restored).toBe(false)
      expect(resolved.form.hostId).toBe(HOST_A)
      expect(resolved.form.name).toBe('Nightly audit (copy)')
      expect(resolved.form.prompt).toBe('Run nightly checks and summarize failures.')
      expect(resolved.form.projectPath).toBe(`kettu-host:${HOST_A}:/srv/source`)
      expect(resolved.form.projectChosen).toBe(true)
      expect(resolved.form.agentId).toBe('claude-code~work')
      expect(resolved.form.userPickedAgent).toBe(true)
      expect(resolved.form.values).toEqual({ model: 'custom-model', effort: 'high' })
      expect(resolved.form.readRoots).toEqual(['/var/log/audit'])
      expect(resolved.form.botId).toBe(BOT_A)
      expect(resolved.form.permissionMode).toBe('accept-edits')
      expect(resolved.form.allowSubsessions).toBe(true)
      expect(resolved.form.timeLimit).toBe(30)
      expect(resolved.form.kept).toBe(25)
      expect(resolved.form.schedule).toEqual({ kind: 'weekly', days: [1, 3, 5], time: '09:30' })
    }
  })

  it('strips Host A project/agent/options/readRoots/botId when duplicating onto Host B', () => {
    const copyA = makeDuplicate(HOST_A)
    const resolved = resolveInitialNewRoutineForm({
      fixedHost: HOST_B,
      savedDraft: null,
      copy: copyA,
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })

    expect(resolved.form.hostId).toBe(HOST_B)
    expect(resolved.form.name).toBe('Nightly audit (copy)')
    expect(resolved.form.prompt).toBe('Run nightly checks and summarize failures.')
    expect(resolved.form.projectPath).toBeNull()
    expect(resolved.form.projectChosen).toBe(false)
    expect(resolved.form.agentId).toBe('codex')
    expect(resolved.form.userPickedAgent).toBe(false)
    expect(resolved.form.values).toEqual({ model: `${HOST_B}:codex:default` })
    expect(resolved.form.readRoots).toEqual([])
    expect(resolved.form.botId).toBeNull()
    expect(resolved.form.scope).toEqual({ level: 'edit', web: true })
    expect(resolved.form.schedule).toEqual({ kind: 'weekly', days: [1, 3, 5], time: '09:30' })
  })

  it('preserves projectChosen for No-project duplicates while resetting foreign host agent/options', () => {
    const noProjectCopyA = makeDuplicate(HOST_A, { projectPath: null })
    const onB = resolveInitialNewRoutineForm({
      fixedHost: HOST_B,
      savedDraft: null,
      copy: noProjectCopyA,
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })

    expect(onB.form.hostId).toBe(HOST_B)
    expect(onB.form.projectPath).toBeNull()
    expect(onB.form.projectChosen).toBe(true)
    expect(onB.form.agentId).toBe('codex')
    expect(onB.form.values).toEqual({ model: `${HOST_B}:codex:default` })
    expect(onB.form.readRoots).toEqual([])
    expect(onB.form.botId).toBeNull()
  })

  it('falls back to default agent if the duplicated routine agent is no longer available on the same host', () => {
    const copyWithRemovedAgent = makeDuplicate(HOST_A, { agentId: 'pi' })
    const onA = resolveInitialNewRoutineForm({
      fixedHost: HOST_A,
      savedDraft: null,
      copy: copyWithRemovedAgent,
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })

    expect(onA.form.projectPath).toBe(`kettu-host:${HOST_A}:/srv/source`)
    expect(onA.form.agentId).toBe('claude-code')
    expect(onA.form.userPickedAgent).toBe(false)
    expect(onA.form.values).toEqual({ model: `${HOST_A}:claude-code:default` })
  })

  it('isolates edited duplicate drafts across host switches and preserves seed/bot host filtering', () => {
    const copyA = makeDuplicate(HOST_A)
    const initialA = resolveInitialNewRoutineForm({
      fixedHost: HOST_A,
      savedDraft: null,
      copy: copyA,
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })
    const editedCopyA: NewRoutineFormState = {
      ...initialA.form,
      name: 'Edited on A',
    }
    const switchedToB = transitionNewRoutineHostScope({
      prevFixedHost: HOST_A,
      nextFixedHost: HOST_B,
      copy: copyA,
      currentForm: editedCopyA,
      dirty: true,
      drafts: {},
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })
    expect(switchedToB.restored).toBe(false)
    expect(switchedToB.nextForm.name).toBe('Nightly audit (copy)')
    expect(switchedToB.nextForm.projectPath).toBeNull()
    expect(switchedToB.nextForm.projectChosen).toBe(false)
    expect(switchedToB.nextForm.agentId).toBe('codex')

    const switchedBackToA = transitionNewRoutineHostScope({
      prevFixedHost: HOST_B,
      nextFixedHost: HOST_A,
      copy: copyA,
      currentForm: switchedToB.nextForm,
      dirty: false,
      drafts: switchedToB.nextDrafts,
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })
    expect(switchedBackToA.restored).toBe(true)
    expect(switchedBackToA.nextForm.name).toBe('Edited on A')
    expect(switchedBackToA.nextForm.projectPath).toBe(`kettu-host:${HOST_A}:/srv/source`)
    expect(switchedBackToA.nextForm.agentId).toBe('claude-code~work')

    // Pre-bound Bot param is kept on its home host and dropped on other hosts.
    const withBotOnA = resolveInitialNewRoutineForm({
      fixedHost: HOST_A,
      savedDraft: null,
      bot: BOT_A,
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })
    expect(withBotOnA.form.botId).toBe(BOT_A)

    const withBotOnB = resolveInitialNewRoutineForm({
      fixedHost: HOST_B,
      savedDraft: null,
      bot: BOT_A,
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })
    expect(withBotOnB.form.botId).toBeNull()
  })

  it('deep-clones mutable fields when restoring a draft so edits never mutate stored state', () => {
    const stored = makeDraft(HOST_A, {
      hostId: HOST_A,
      projectPath: HOST_A_PROJ_1,
      projectChosen: true,
      agentId: 'claude-code',
      values: { model: 'sonnet' },
      readRoots: ['/srv/docs'],
      scope: { level: 'edit', web: false },
      schedule: { kind: 'weekly', days: [1, 2], time: '08:00' },
    })

    const restored = resolveInitialNewRoutineForm({
      fixedHost: HOST_A,
      savedDraft: stored,
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })

    restored.form.values.model = 'opus'
    restored.form.readRoots.push('/srv/extra')
    restored.form.scope.web = true
    if (restored.form.schedule.kind === 'weekly') restored.form.schedule.days.push(5)

    expect(stored.values).toEqual({ model: 'sonnet' })
    expect(stored.readRoots).toEqual(['/srv/docs'])
    expect(stored.scope).toEqual({ level: 'edit', web: false })
    expect(stored.schedule).toEqual({ kind: 'weekly', days: [1, 2], time: '08:00' })
  })
})

describe('routine-new-draft pre-submit validation', () => {
  it('accepts consistent submissions on local, remote, and all-hosts scopes', () => {
    expect(
      validateNewRoutineSubmission({
        fixedHost: null,
        projectPath: LOCAL_PROJ_2,
        projectChosen: true,
        agentId: 'claude-code',
        botId: BOT_LOCAL,
        readRoots: ['/tmp/docs'],
        defaultHostId: null,
        checkAgentAvailability,
      }),
    ).toEqual({ ok: true, hostId: null })

    expect(
      validateNewRoutineSubmission({
        fixedHost: HOST_B,
        projectPath: HOST_B_PROJ_1,
        projectChosen: true,
        agentId: 'codex',
        botId: BOT_B,
        readRoots: ['/srv/beta/docs'],
        defaultHostId: HOST_B,
        checkAgentAvailability,
      }),
    ).toEqual({ ok: true, hostId: HOST_B })

    expect(
      validateNewRoutineSubmission({
        fixedHost: undefined,
        projectPath: HOST_A_PROJ_1,
        projectChosen: true,
        agentId: 'claude-code~work',
        botId: BOT_A,
        readRoots: [],
        defaultHostId: null,
        checkAgentAvailability,
        isHostKnown: (id) => id === HOST_A,
      }),
    ).toEqual({ ok: true, hostId: HOST_A })
  })

  it('blocks every form of cross-host mismatch before calling routines.create', () => {
    // Live host filter changed mid-click.
    expect(
      validateNewRoutineSubmission({
        fixedHost: HOST_A,
        liveFixedHost: HOST_B,
        projectPath: HOST_A_PROJ_1,
        projectChosen: true,
        agentId: 'claude-code',
        botId: null,
        readRoots: [],
        defaultHostId: HOST_A,
        checkAgentAvailability,
      }),
    ).toEqual({ ok: false, reason: 'host_scope_mismatch' })

    // Host A projectPath paired with Host B fixedHost.
    expect(
      validateNewRoutineSubmission({
        fixedHost: HOST_B,
        projectPath: HOST_A_PROJ_1,
        projectChosen: true,
        agentId: 'codex',
        botId: null,
        readRoots: [],
        defaultHostId: HOST_B,
        checkAgentAvailability,
      }),
    ).toEqual({ ok: false, reason: 'project_host_mismatch' })

    // Agent unavailable on Host B.
    expect(
      validateNewRoutineSubmission({
        fixedHost: HOST_B,
        projectPath: HOST_B_PROJ_1,
        projectChosen: true,
        agentId: 'claude-code~work',
        botId: null,
        readRoots: [],
        defaultHostId: HOST_B,
        checkAgentAvailability,
      }),
    ).toEqual({ ok: false, reason: 'agent_not_on_host' })

    // Foreign botId on Host B.
    expect(
      validateNewRoutineSubmission({
        fixedHost: HOST_B,
        projectPath: HOST_B_PROJ_1,
        projectChosen: true,
        agentId: 'codex',
        botId: BOT_A,
        readRoots: [],
        defaultHostId: HOST_B,
        checkAgentAvailability,
      }),
    ).toEqual({ ok: false, reason: 'bot_host_mismatch' })

    // Foreign host-prefixed readRoot.
    expect(
      validateNewRoutineSubmission({
        fixedHost: HOST_B,
        projectPath: HOST_B_PROJ_1,
        projectChosen: true,
        agentId: 'codex',
        botId: null,
        readRoots: [HOST_A_PROJ_1],
        defaultHostId: HOST_B,
        checkAgentAvailability,
      }),
    ).toEqual({ ok: false, reason: 'read_root_host_mismatch' })

    // Missing project choice and missing agent.
    expect(
      validateNewRoutineSubmission({
        fixedHost: HOST_B,
        projectPath: null,
        projectChosen: false,
        agentId: 'codex',
        botId: null,
        readRoots: [],
        defaultHostId: HOST_B,
        checkAgentAvailability,
      }),
    ).toEqual({ ok: false, reason: 'missing_project' })

    expect(
      validateNewRoutineSubmission({
        fixedHost: HOST_B,
        projectPath: HOST_B_PROJ_1,
        projectChosen: true,
        agentId: null,
        botId: null,
        readRoots: [],
        defaultHostId: HOST_B,
        checkAgentAvailability,
      }),
    ).toEqual({ ok: false, reason: 'missing_agent' })

    // Malformed qualified path.
    expect(
      validateNewRoutineSubmission({
        fixedHost: undefined,
        projectPath: 'kettu-host:not-a-valid-id:/srv/repo',
        projectChosen: true,
        agentId: 'claude-code',
        botId: null,
        readRoots: [],
        defaultHostId: null,
        checkAgentAvailability,
      }),
    ).toEqual({ ok: false, reason: 'project_host_mismatch' })

    // Unpaired host in all-hosts mode.
    expect(
      validateNewRoutineSubmission({
        fixedHost: undefined,
        projectPath: HOST_C_PROJ,
        projectChosen: true,
        agentId: 'opencode',
        botId: null,
        readRoots: [],
        defaultHostId: null,
        checkAgentAvailability,
        isHostKnown: (id) => id === HOST_A || id === HOST_B,
      }),
    ).toEqual({ ok: false, reason: 'project_host_mismatch' })

    // Re-validates live schedule at submission time so an expired one-shot is blocked (#7145).
    expect(
      validateNewRoutineSubmission({
        fixedHost: null,
        projectPath: LOCAL_PROJ_1,
        projectChosen: true,
        agentId: 'claude-code',
        botId: null,
        readRoots: [],
        defaultHostId: null,
        schedule: { kind: 'once', at: '2026-12-21T09:00', timeZone: 'Asia/Shanghai' },
        now: Date.parse('2026-12-21T09:00:05+08:00'),
        checkAgentAvailability,
      }),
    ).toEqual({
      ok: false,
      reason: 'invalid_schedule',
      scheduleProblem: { reason: 'past', field: 'time' },
    })

    // Future one-shot passes live submit-time validation.
    expect(
      validateNewRoutineSubmission({
        fixedHost: null,
        projectPath: LOCAL_PROJ_1,
        projectChosen: true,
        agentId: 'claude-code',
        botId: null,
        readRoots: [],
        defaultHostId: null,
        schedule: { kind: 'once', at: '2026-12-21T09:00', timeZone: 'Asia/Shanghai' },
        now: Date.parse('2026-12-21T08:59:50+08:00'),
        checkAgentAvailability,
      }),
    ).toEqual({ ok: true, hostId: null })
  })
})

describe('project-level New routine pre-fill (#6326)', () => {
  it('generates distinct draft keys per projectPath while keeping omitted projectPath keys unchanged', () => {
    const plain = newRoutineDraftKey({ fixedHost: undefined })
    const proj1 = newRoutineDraftKey({ fixedHost: undefined, projectPath: LOCAL_PROJ_1 })
    const proj2 = newRoutineDraftKey({ fixedHost: undefined, projectPath: LOCAL_PROJ_2 })
    const remoteProj = newRoutineDraftKey({ fixedHost: undefined, projectPath: HOST_A_PROJ_1 })

    expect(newRoutineDraftKey({ fixedHost: undefined, projectPath: null })).toBe(plain)
    expect(new Set([plain, proj1, proj2, remoteProj]).size).toBe(4)
  })

  it('pre-fills the project field ahead of preferredProjectPaths for local and remote projects', () => {
    const localResolved = resolveInitialNewRoutineForm({
      fixedHost: null,
      savedDraft: null,
      projectPath: LOCAL_PROJ_2,
      preferredProjectPaths: [LOCAL_PROJ_1],
      knownProjectPaths: new Set([LOCAL_PROJ_1, LOCAL_PROJ_2]),
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })
    expect(localResolved.form.hostId).toBeNull()
    expect(localResolved.form.projectPath).toBe(LOCAL_PROJ_2)
    expect(localResolved.form.projectChosen).toBe(true)
    expect(localResolved.form.agentId).toBe('claude-code')

    // All-hosts mode targeting a remote project resolves that remote host and its default agent.
    const remoteInAll = resolveInitialNewRoutineForm({
      fixedHost: undefined,
      savedDraft: null,
      projectPath: HOST_B_PROJ_1,
      preferredProjectPaths: [LOCAL_PROJ_1],
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
      isHostKnown: (id) => id === HOST_A || id === HOST_B,
    })
    expect(remoteInAll.form.hostId).toBe(HOST_B)
    expect(remoteInAll.form.projectPath).toBe(HOST_B_PROJ_1)
    expect(remoteInAll.form.projectChosen).toBe(true)
    expect(remoteInAll.form.agentId).toBe('codex')
    expect(remoteInAll.form.values).toEqual({ model: `${HOST_B}:codex:default` })

    // Single-host mode rejects a cross-host projectPath pre-fill instead of leaking hosts.
    const mismatchedHost = resolveInitialNewRoutineForm({
      fixedHost: HOST_A,
      savedDraft: null,
      projectPath: HOST_B_PROJ_1,
      preferredProjectPaths: [HOST_A_PROJ_1],
      knownProjectPaths: new Set([HOST_A_PROJ_1, HOST_B_PROJ_1]),
      resolveDefaultAgent,
      resolveInitialValues,
      checkAgentAvailability,
    })
    expect(mismatchedHost.form.hostId).toBe(HOST_A)
    expect(mismatchedHost.form.projectPath).toBe(HOST_A_PROJ_1)
    expect(mismatchedHost.form.projectChosen).toBe(true)
  })
})
