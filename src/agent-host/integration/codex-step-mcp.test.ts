import { expect, it, onTestFinished, vi } from 'vitest'
import { FakeAppServer, turn } from '../testing/fake-app-server'
import { startTestHost } from '../testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const WORKFLOW = `format: 1
name: Fix a bug
steps:
  - id: fix
    name: Fix
    prompt: Fix it.
    outcomes:
      - name: Fixed
        end: done
`

async function startStep() {
  const server = new FakeAppServer()
  const host = await startTestHost({ fakeAppServer: server })
  onTestFinished(() => host.stop())
  const window = host.connect()
  await window.request('projects.add', { path: host.project })
  const { entry } = await window.request('workflows.save', { text: WORKFLOW, approve: true })
  const task = await window.request('tasks.start', {
    projectPath: host.project,
    workflowId: entry.id,
    text: 'Fix the login bug',
    title: 'Login bug',
    agentId: 'codex',
    options: {},
    worktree: false,
  })
  const round = async () => (await window.request('tasks.get', { taskId: task.id })).rounds[0]!
  await vi.waitFor(() => expect(server.sent('turn/start')).toHaveLength(1), { timeout: 10_000 })
  const step = (await round()).sessionId!
  const { threadId } = server.sent('turn/start')[0]!
  const complete = (n: number) =>
    server.notify('turn/completed', { threadId, turn: turn(`turn-${n}`, 'completed') })
  const logs = () =>
    host.host.diagnostics
      .logEntries()
      .filter((entry) => entry.message === `Session ${step}: workflow step MCP tools`)
      .map((entry) => entry.data)
  return { host, server, round, step, complete, logs }
}

const offline = {
  connected: false,
  shared: false,
  listed: false,
  tools: [],
  reportViaGateway: false,
}

it('stops a Codex step after one turn without Kettu MCP and logs only discovery data', async () => {
  const { server, round, complete, logs } = await startStep()
  complete(1)
  await vi.waitFor(async () => {
    const { stuck } = await round()
    expect(stuck).toMatchObject({
      reason: 'start_failed',
      detail: expect.stringContaining('did not connect to Kettu MCP'),
    })
    expect(stuck?.detail).not.toContain('stdio')
  })
  expect(server.sent('turn/start')).toHaveLength(1)
  expect(logs()).toEqual([offline])
})

it.each([true, false])(
  'checks the second turn after a reminder (grant replaced: %s)',
  async (replaced) => {
    const { host, server, round, step, complete, logs } = await startStep()
    const service = host.host.artifactService
    const { mcp_servers } = server.sent('thread/start')[0]!.config as {
      mcp_servers: { kettu: { url: string; http_headers: Record<string, string> } }
    }
    const { url, http_headers } = mcp_servers.kettu
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        ...http_headers,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    expect(await response.json()).toMatchObject({
      result: { tools: expect.arrayContaining([expect.objectContaining({ name: 'report_step' })]) },
    })
    complete(1)
    await vi.waitFor(() => expect(server.sent('turn/start')).toHaveLength(2))
    const thread = await host.host.sessions.open(step)
    expect(thread.entries.filter((entry) => entry.kind === 'user')).toHaveLength(2)
    if (replaced) {
      service.revoke(step)
      service.servers(step, host.project)
    }
    complete(2)
    await vi.waitFor(async () => {
      expect((await round()).stuck?.reason).toBe(replaced ? 'start_failed' : 'no_report')
    })
    expect(logs()).toHaveLength(replaced ? 2 : 1)
    if (replaced) expect(logs()[1]).toEqual(offline)
  },
)
