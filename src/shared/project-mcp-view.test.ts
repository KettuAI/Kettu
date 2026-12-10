import { describe, expect, it } from 'vitest'
import type { MarketServer } from './marketplace'
import {
  buildProjectMcpSummary,
  classifyManagedServerForProject,
  declaredSourceFileLabel,
  toggleServerForProject,
  type ProjectDeclaredMcpServer,
} from './project-mcp-view'

const PROJECT_A = '/work/alpha'
const PROJECT_B = '/work/beta'

function makeServer(overrides: Partial<MarketServer> & { id: string; name: string }): MarketServer {
  return {
    title: overrides.name,
    source: 'manual',
    version: null,
    spec: { type: 'stdio', command: 'npx', args: ['-y', overrides.name], env: [] },
    agents: 'all',
    on: true,
    ...overrides,
  }
}

describe('classifyManagedServerForProject', () => {
  it('classifies global, only-this, only-selected, disabled-project, and disabled-global scopes', () => {
    const globalSrv = makeServer({ id: 's1', name: 'github' })
    expect(classifyManagedServerForProject(globalSrv, PROJECT_A)).toMatchObject({
      active: true,
      scope: 'global',
      canToggle: true,
    })

    const exceptOther = makeServer({
      id: 's2',
      name: 'linear',
      projects: { mode: 'except', paths: [PROJECT_B] },
    })
    expect(classifyManagedServerForProject(exceptOther, PROJECT_A)).toMatchObject({
      active: true,
      scope: 'global',
      canToggle: true,
    })

    const exceptThis = makeServer({
      id: 's3',
      name: 'figma',
      projects: { mode: 'except', paths: [PROJECT_A] },
    })
    expect(classifyManagedServerForProject(exceptThis, PROJECT_A)).toMatchObject({
      active: false,
      scope: 'disabled-project',
      canToggle: true,
    })

    const onlyThis = makeServer({
      id: 's4',
      name: 'reports',
      projects: { mode: 'only', paths: [PROJECT_A] },
    })
    expect(classifyManagedServerForProject(onlyThis, PROJECT_A)).toMatchObject({
      active: true,
      scope: 'only-this',
      canToggle: true,
    })

    const onlySelected = makeServer({
      id: 's5',
      name: 'postgres',
      projects: { mode: 'only', paths: [PROJECT_A, PROJECT_B] },
    })
    expect(classifyManagedServerForProject(onlySelected, PROJECT_A)).toMatchObject({
      active: true,
      scope: 'only-selected',
      canToggle: true,
    })

    const onlyOther = makeServer({
      id: 's6',
      name: 'sentry',
      projects: { mode: 'only', paths: [PROJECT_B] },
    })
    expect(classifyManagedServerForProject(onlyOther, PROJECT_A)).toMatchObject({
      active: false,
      scope: 'disabled-project',
      canToggle: true,
    })

    const globalOff = makeServer({ id: 's7', name: 'slack', on: false })
    expect(classifyManagedServerForProject(globalOff, PROJECT_A)).toMatchObject({
      active: false,
      scope: 'disabled-global',
      canToggle: false,
      pluginDisabled: false,
    })

    const pluginOff = makeServer({ id: 'plugin:acme:tools', name: 'tools', source: 'plugin' })
    expect(
      classifyManagedServerForProject(pluginOff, PROJECT_A, { pluginDisabled: true }),
    ).toMatchObject({
      active: false,
      scope: 'disabled-global',
      canToggle: false,
      pluginDisabled: true,
    })
  })
})

describe('toggleServerForProject', () => {
  it('converts a global server to except-list when disabled, and back to global when re-enabled', () => {
    const server = makeServer({
      id: 's1',
      name: 'github',
      toolsOff: ['delete_repo'],
      terminal: false,
    })

    const disabled = toggleServerForProject(server, PROJECT_A, false)
    expect(disabled.projects).toEqual({ mode: 'except', paths: [PROJECT_A] })
    expect(disabled.toolsOff).toEqual(['delete_repo'])
    expect(disabled.terminal).toBe(false)

    // Idempotent when toggling off again
    expect(toggleServerForProject(disabled, PROJECT_A, false)).toBe(disabled)

    // Re-enabling drops the empty `except` rule back to global (`projects` omitted)
    const restored = toggleServerForProject(disabled, PROJECT_A, true)
    expect(restored.projects).toBeUndefined()
    expect(restored.on).toBe(true)
  })

  it('preserves other excluded projects when adding or removing one project from except-list', () => {
    const server = makeServer({
      id: 's1',
      name: 'github',
      projects: { mode: 'except', paths: [PROJECT_B] },
    })

    const bothExcluded = toggleServerForProject(server, PROJECT_A, false)
    expect(bothExcluded.projects).toEqual({ mode: 'except', paths: [PROJECT_B, PROJECT_A] })

    const onlyBExcluded = toggleServerForProject(bothExcluded, PROJECT_A, true)
    expect(onlyBExcluded.projects).toEqual({ mode: 'except', paths: [PROJECT_B] })
  })

  it('adds and removes the target project in only-mode without disturbing other selected projects', () => {
    const emptyOnly = makeServer({
      id: 's1',
      name: 'reports',
      projects: { mode: 'only', paths: [] },
    })
    const addedA = toggleServerForProject(emptyOnly, PROJECT_A, true)
    expect(addedA.projects).toEqual({ mode: 'only', paths: [PROJECT_A] })

    const addedB = toggleServerForProject(addedA, PROJECT_B, true)
    expect(addedB.projects).toEqual({ mode: 'only', paths: [PROJECT_A, PROJECT_B] })

    const removedA = toggleServerForProject(addedB, PROJECT_A, false)
    expect(removedA.projects).toEqual({ mode: 'only', paths: [PROJECT_B] })

    const removedB = toggleServerForProject(removedA, PROJECT_B, false)
    expect(removedB.projects).toEqual({ mode: 'only', paths: [] })
  })

  it('does not mutate globally disabled servers from a single project toggle', () => {
    const offServer = makeServer({ id: 's1', name: 'slack', on: false })
    expect(toggleServerForProject(offServer, PROJECT_A, true)).toBe(offServer)
    expect(toggleServerForProject(offServer, PROJECT_A, false)).toBe(offServer)
  })
})

describe('declaredSourceFileLabel', () => {
  it('normalizes relative prefixes and Windows separators, defaulting to .mcp.json', () => {
    expect(declaredSourceFileLabel(['.mcp.json'])).toBe('.mcp.json')
    expect(declaredSourceFileLabel(['./.mcp.json'])).toBe('.mcp.json')
    expect(declaredSourceFileLabel(['.cursor\\mcp.json'])).toBe('.cursor/mcp.json')
    expect(declaredSourceFileLabel([])).toBe('.mcp.json')
  })
})

describe('buildProjectMcpSummary', () => {
  const declaredList: ProjectDeclaredMcpServer[] = [
    {
      name: 'skipped-local',
      target: 'node skipped.js',
      files: ['.mcp.json'],
      filePath: '/work/alpha/.mcp.json',
      consent: 'skipped',
    },
    {
      name: 'playwright-local',
      target: 'npx @playwright/mcp',
      files: ['.mcp.json'],
      filePath: '/work/alpha/.mcp.json',
      consent: 'allowed',
    },
    {
      name: 'pending-local',
      target: 'https://mcp.example.com',
      files: ['.cursor/mcp.json'],
      filePath: '/work/alpha/.cursor/mcp.json',
      consent: 'pending',
    },
  ]

  it('sorts active managed and allowed declared servers ahead, counting only active/allowed entries', () => {
    const servers: MarketServer[] = [
      makeServer({ id: 'm-off', name: 'zeta', on: false }),
      makeServer({
        id: 'm-excluded',
        name: 'figma-dev',
        projects: { mode: 'except', paths: [PROJECT_A] },
      }),
      makeServer({
        id: 'm-only',
        name: 'kettu-admin-reports',
        projects: { mode: 'only', paths: [PROJECT_A] },
      }),
      makeServer({ id: 'm-global', name: 'github' }),
    ]

    const summary = buildProjectMcpSummary({
      servers,
      projectPath: PROJECT_A,
      declared: declaredList,
    })

    expect(summary.managed.map((item) => `${item.server.name}:${item.scope}`)).toEqual([
      'github:global',
      'kettu-admin-reports:only-this',
      'figma-dev:disabled-project',
      'zeta:disabled-global',
    ])
    expect(summary.declared.map((item) => `${item.name}:${item.consent}`)).toEqual([
      'playwright-local:allowed',
      'pending-local:pending',
      'skipped-local:skipped',
    ])
    // 2 active managed (github, kettu-admin-reports) + 1 allowed declared (playwright-local)
    expect(summary.activeCount).toBe(3)
    expect(summary.hasSkippedDeclared).toBe(true)
    expect(summary.hasPendingDeclared).toBe(true)
  })

  it('keeps row positions stable when pinnedManagedOrder is provided after a live toggle', () => {
    const github = makeServer({ id: 'm-global', name: 'github' })
    const figma = makeServer({
      id: 'm-excluded',
      name: 'figma-dev',
      projects: { mode: 'except', paths: [PROJECT_A] },
    })
    const initial = buildProjectMcpSummary({
      servers: [figma, github],
      projectPath: PROJECT_A,
      declared: [],
    })
    const pinned = initial.managed.map((item) => item.server.id)
    expect(pinned).toEqual(['m-global', 'm-excluded'])

    const toggledOff = toggleServerForProject(github, PROJECT_A, false)
    const toggledOn = toggleServerForProject(figma, PROJECT_A, true)
    const after = buildProjectMcpSummary({
      servers: [toggledOn, toggledOff],
      projectPath: PROJECT_A,
      declared: [],
      pinnedManagedOrder: pinned,
    })

    expect(after.managed.map((item) => `${item.server.id}:${item.active}`)).toEqual([
      'm-global:false',
      'm-excluded:true',
    ])
    expect(after.activeCount).toBe(1)
  })
})
