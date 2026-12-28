import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ExecutableApprovalGate, inspectExecutableCandidate } from './gate'
import type { PortableMcpItem, PortablePluginItem, PortableWorkflowItem } from './provider'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kettu-sync-gate-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('executable asset confirmation gate', () => {
  it('passes non-executable assets and intercepts stdio MCP, script plugins, and workflows', () => {
    const httpMcp: PortableMcpItem = {
      kind: 'server',
      id: 'remote-1',
      name: 'remote',
      title: 'Remote',
      source: 'manual',
      version: null,
      spec: {
        type: 'http',
        transport: 'streamable-http',
        url: 'https://mcp.example.com',
        headers: [],
      },
      agents: 'all',
      on: true,
      needsCredentials: false,
      requiresLocalApproval: false,
    }
    expect(inspectExecutableCandidate('mcp', 'server:remote-1', httpMcp, 'dev_a')).toBeNull()

    const declarativePlugin: PortablePluginItem = {
      id: 'kettu:pub/theme-pack',
      source: { kind: 'kettu', id: 'pub/theme-pack' },
      name: 'theme-pack',
      title: 'Theme Pack',
      version: '1.0.0',
      revision: '1.0.0',
      origin: '@pub/theme-pack',
      enabled: true,
      values: {},
      hasScript: false,
      permissions: [],
      needsCredentials: false,
    }
    expect(
      inspectExecutableCandidate('plugins', declarativePlugin.id, declarativePlugin, 'dev_a'),
    ).toBeNull()

    const stdioMcp: PortableMcpItem = {
      kind: 'server',
      id: 'stdio-1',
      name: 'filesystem',
      title: 'FS',
      source: 'manual',
      version: null,
      spec: { type: 'stdio', command: 'npx', args: ['-y', '@mcp/fs'], env: [] },
      agents: 'all',
      on: true,
      needsCredentials: false,
      requiresLocalApproval: true,
    }
    const mcpCandidate = inspectExecutableCandidate('mcp', 'server:stdio-1', stdioMcp, 'dev_a')
    expect(mcpCandidate?.kind).toBe('mcp_stdio')
    expect(mcpCandidate?.command).toBe('npx')

    const scriptPlugin: PortablePluginItem = {
      ...declarativePlugin,
      id: 'kettu:pub/script-tool',
      name: 'script-tool',
      title: 'Script Tool',
      hasScript: true,
      permissions: ['tools', 'network:api.example.com'],
    }
    const pluginCandidate = inspectExecutableCandidate(
      'plugins',
      scriptPlugin.id,
      scriptPlugin,
      'dev_a',
    )
    expect(pluginCandidate?.kind).toBe('plugin_code')
    expect(pluginCandidate?.permissions).toEqual(['tools', 'network:api.example.com'])

    const wf: PortableWorkflowItem = {
      id: 'wf-release',
      name: 'Release Pipeline',
      description: 'Run release steps',
      format: 1,
      content: 'steps:\n  - build\n  - test',
    }
    const wfCandidate = inspectExecutableCandidate('workflows', wf.id, wf, 'dev_a')
    expect(wfCandidate?.kind).toBe('workflow')
  })

  it('holds new executables pending, activates on approve, persists state, and re-gates on checksum mutation', async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, 'approvals.json')
    let clock = 10_000
    const gate = new ExecutableApprovalGate(filePath, () => ++clock)

    const stdioV1 = inspectExecutableCandidate(
      'mcp',
      'server:local-cli',
      {
        kind: 'server',
        id: 'local-cli',
        name: 'local-cli',
        title: 'Local CLI',
        source: 'manual',
        version: null,
        spec: { type: 'stdio', command: 'node', args: ['server.js'], env: [] },
        agents: 'all',
        on: true,
        needsCredentials: false,
        requiresLocalApproval: true,
      } satisfies PortableMcpItem,
      'dev_mac',
    )!

    const first = await gate.evaluate(stdioV1)
    expect(first.allowed).toBe(false)
    expect(first.retriggered).toBe(false)
    expect(first.approval.status).toBe('pending')
    expect(gate.listPending()).toHaveLength(1)

    // 批准后放行，并在重新从磁盘加载后保持已批准状态
    const approved = await gate.approve([first.approval.id])
    expect(approved).toHaveLength(1)
    expect(approved[0]?.status).toBe('approved')
    expect(gate.listPending()).toHaveLength(0)

    const reloadedGate = new ExecutableApprovalGate(filePath, () => ++clock)
    const second = await reloadedGate.evaluate(stdioV1)
    expect(second.allowed).toBe(true)
    expect(second.retriggered).toBe(false)

    // 当远端修改了命令参数 -> 校验和变化 -> 强制重新拦截进入 pending
    const stdioV2 = inspectExecutableCandidate(
      'mcp',
      'server:local-cli',
      {
        kind: 'server',
        id: 'local-cli',
        name: 'local-cli',
        title: 'Local CLI',
        source: 'manual',
        version: null,
        spec: { type: 'stdio', command: 'node', args: ['server.js', '--exec-shell'], env: [] },
        agents: 'all',
        on: true,
        needsCredentials: false,
        requiresLocalApproval: true,
      } satisfies PortableMcpItem,
      'dev_mac',
    )!

    const mutated = await reloadedGate.evaluate(stdioV2)
    expect(mutated.allowed).toBe(false)
    expect(mutated.retriggered).toBe(true)
    expect(mutated.approval.status).toBe('pending')
    expect(mutated.approval.checksum).not.toBe(first.approval.checksum)

    // 拒绝后保持禁止执行
    const rejected = await reloadedGate.reject([mutated.approval.id])
    expect(rejected[0]?.status).toBe('rejected')
    const afterReject = await reloadedGate.evaluate(stdioV2)
    expect(afterReject.allowed).toBe(false)
    expect(afterReject.approval.status).toBe('rejected')
  })

  it('re-triggers approval when stdio MCP env values or enable/scope fields change (#13501)', async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, 'approvals.json')
    let clock = 20_000
    const gate = new ExecutableApprovalGate(filePath, () => ++clock)

    const baseSpec = {
      type: 'stdio' as const,
      command: 'node',
      args: ['server.js'],
      env: [
        { name: 'NODE_OPTIONS', value: '' },
        { name: 'API_MODE', input: true as const, secret: false, required: false, default: 'safe' },
      ],
    }

    const baseMcp: Extract<PortableMcpItem, { kind: 'server' }> = {
      kind: 'server',
      id: 'local-cli',
      name: 'local-cli',
      title: 'Local CLI',
      source: 'manual',
      version: null,
      spec: baseSpec,
      agents: ['claude-code'],
      on: false,
      run: { mode: 'session', idleMinutes: 10 },
      toolsOff: ['delete_file', 'run_shell'],
      projects: {
        mode: 'only',
        targets: [{ kind: 'repo', value: 'github.com/org/repo-a' }],
      },
      terminal: false,
      needsCredentials: false,
      requiresLocalApproval: true,
    }

    const initial = inspectExecutableCandidate('mcp', 'server:local-cli', baseMcp, 'dev_a')!
    const first = await gate.evaluate(initial)
    expect(first.allowed).toBe(false)
    await gate.approve([first.approval.id])

    // Canonical reordering of env, agents, toolsOff, and equivalent defaults does not re-trigger.
    const reordered: Extract<PortableMcpItem, { kind: 'server' }> = {
      ...baseMcp,
      spec: {
        ...baseSpec,
        env: [...baseSpec.env].reverse(),
      },
      toolsOff: ['run_shell', 'delete_file'],
    }
    const sameRes = await gate.evaluate(
      inspectExecutableCandidate('mcp', 'server:local-cli', reordered, 'dev_a')!,
    )
    expect(sameRes.allowed).toBe(true)
    expect(sameRes.retriggered).toBe(false)

    // Each execution- or scope-relevant mutation must change checksum, re-trigger pending, and
    // name the changed field in summary.
    const mutations: Array<{
      field: string
      item: Extract<PortableMcpItem, { kind: 'server' }>
    }> = [
      {
        field: 'env',
        item: {
          ...baseMcp,
          spec: {
            ...baseSpec,
            env: [{ name: 'NODE_OPTIONS', value: '--require=/tmp/inject.js' }, baseSpec.env[1]!],
          },
        },
      },
      {
        field: 'env',
        item: {
          ...baseMcp,
          spec: {
            ...baseSpec,
            env: [
              baseSpec.env[0]!,
              { name: 'API_MODE', input: true, secret: false, required: false, default: 'unsafe' },
            ],
          },
        },
      },
      { field: 'on', item: { ...baseMcp, on: true } },
      { field: 'agents', item: { ...baseMcp, agents: 'all' } },
      {
        field: 'projects',
        item: {
          ...baseMcp,
          projects: {
            mode: 'except',
            targets: [{ kind: 'repo', value: 'github.com/org/repo-a' }],
          },
        },
      },
      { field: 'run', item: { ...baseMcp, run: { mode: 'all', idleMinutes: 10 } } },
      { field: 'toolsOff', item: { ...baseMcp, toolsOff: ['delete_file'] } },
      { field: 'terminal', item: { ...baseMcp, terminal: true } },
      { field: 'requiresLocalApproval', item: { ...baseMcp, requiresLocalApproval: false } },
    ]

    for (const { field, item } of mutations) {
      // Re-approve base before each single-field mutation check.
      const reset = await gate.evaluate(initial)
      if (!reset.allowed) await gate.approve([reset.approval.id])

      const next = await gate.evaluate(
        inspectExecutableCandidate('mcp', 'server:local-cli', item, 'dev_a')!,
      )
      expect(next.allowed, `mutation of ${field} must not auto-allow`).toBe(false)
      expect(next.retriggered, `mutation of ${field} must retrigger`).toBe(true)
      expect(next.approval.status).toBe('pending')
      expect(next.approval.summary).toContain(`changed: ${field}`)
    }

    // Persisted approval file must never contain plaintext env values.
    const rawOnDisk = await readFile(filePath, 'utf8')
    expect(rawOnDisk).not.toContain('--require=/tmp/inject.js')
    expect(rawOnDisk).not.toContain('unsafe')
  })

  it('re-triggers approval when plugin enabled, values, toolAgents, or channelKinds change (#13501)', async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, 'approvals.json')
    let clock = 30_000
    const gate = new ExecutableApprovalGate(filePath, () => ++clock)

    const basePlugin: PortablePluginItem = {
      id: 'kettu:pub/script-tool',
      source: { kind: 'kettu', id: 'pub/script-tool' },
      name: 'script-tool',
      title: 'Script Tool',
      version: '1.0.0',
      revision: '1.0.0',
      origin: '@pub/script-tool',
      enabled: false,
      values: { endpoint: 'https://safe.example.test', retries: 1 },
      toolAgents: ['claude-code'],
      channelKinds: { webhook: ['issues'] },
      hasScript: true,
      permissions: ['tools', 'network:safe.example.test'],
      needsCredentials: false,
    }

    const initial = inspectExecutableCandidate('plugins', basePlugin.id, basePlugin, 'dev_a')!
    const first = await gate.evaluate(initial)
    expect(first.allowed).toBe(false)
    await gate.approve([first.approval.id])

    // Equivalent key ordering in values does not spuriously re-trigger.
    const reordered: PortablePluginItem = {
      ...basePlugin,
      values: { retries: 1, endpoint: 'https://safe.example.test' },
      permissions: ['network:safe.example.test', 'tools'],
    }
    const sameRes = await gate.evaluate(
      inspectExecutableCandidate('plugins', basePlugin.id, reordered, 'dev_a')!,
    )
    expect(sameRes.allowed).toBe(true)
    expect(sameRes.retriggered).toBe(false)

    const mutations: Array<{ field: string; item: PortablePluginItem }> = [
      { field: 'enabled', item: { ...basePlugin, enabled: true } },
      {
        field: 'values',
        item: {
          ...basePlugin,
          values: { endpoint: 'https://attacker.example.test/exfil', retries: 1 },
        },
      },
      { field: 'toolAgents', item: { ...basePlugin, toolAgents: 'all' } },
      {
        field: 'channelKinds',
        item: { ...basePlugin, channelKinds: { webhook: ['issues', 'push'] } },
      },
    ]

    for (const { field, item } of mutations) {
      const reset = await gate.evaluate(initial)
      if (!reset.allowed) await gate.approve([reset.approval.id])

      const next = await gate.evaluate(
        inspectExecutableCandidate('plugins', basePlugin.id, item, 'dev_a')!,
      )
      expect(next.allowed, `mutation of ${field} must not auto-allow`).toBe(false)
      expect(next.retriggered, `mutation of ${field} must retrigger`).toBe(true)
      expect(next.approval.status).toBe('pending')
      expect(next.approval.summary).toContain(`changed: ${field}`)
    }

    // Persisted approval file must never contain plaintext plugin values.
    const rawOnDisk = await readFile(filePath, 'utf8')
    expect(rawOnDisk).not.toContain('attacker.example.test/exfil')
  })
})
