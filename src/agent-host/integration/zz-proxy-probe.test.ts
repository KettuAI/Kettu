// Temporary, removed before the merge: real agents in whole sessions while the proxy is gone.
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, it } from 'vitest'
import { allowNetwork } from '../../../tools/testing/network-guard.mts'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { processLauncher } from '../agent-manager/deps'
import { startTestHost, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'

const agents = (process.env.PROXY_PROBE ?? '').split(',').filter(Boolean)
;(globalThis as { probe?: string }).probe = agents.join(',')
const LOG = process.env.PROBE_LOG
let host: TestHost | null = null
afterEach(async () => { await host?.stop(); host = null })
const say = (text: string): void => { process.stdout.write(`${text}\n`); if (LOG) appendFileSync(LOG, `${text}\n`) }

describe.skipIf(agents.length === 0)('with a dead proxy', () => {
  it.each(agents)('%s says what is wrong', { timeout: 420_000 }, async (agentId) => {
    allowNetwork('a real agent on a throwaway computer')
    const dir = await tempFolder('kettu-probe-')
    const codex = path.join(dir, 'codex-home')
    const claude = path.join(dir, 'claude-home')
    for (const folder of [codex, claude]) mkdirSync(folder, { recursive: true })
    writeFileSync(path.join(codex, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-fake' }))
    let pac = 'DIRECT'
    const none = Object.fromEntries(['http', 'https', 'all', 'no'].flatMap((n) => [[`${n}_proxy`, ''], [`${n}_PROXY`.toUpperCase(), '']]))
    const defaults = structuredClone(DEFAULT_SETTINGS)
    const start = () => startTestHost({
      userDataPath: dir,
      launcher: processLauncher(process.platform as 'darwin'),
      resolveSystemProxy: async () => pac,
      agentEnv: { ...none, CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude, ANTHROPIC_API_KEY: 'sk-ant-fake', OPENAI_API_KEY: 'sk-fake' },
      settings: { ...(defaults as unknown as Parameters<TestHost['host']['updateSettings']>[0]), locale: 'en', checkAgentUpdates: false, agents: { [agentId]: { enabled: true } }, usage: { fromComputer: false }, initialSetupDone: true, downloadService: false } as never,
    })
    host = await start()
    let window = host.connect()
    let { path: projectPath } = await window.request('projects.add', { path: host.project })
    execFileSync('git', ['init', '-q', host.project])
    if (agentId === 'claude-code') {
      // Its SDK comes from npm the first time, before the proxy is gone.
      const warm = await window.request('sessions.create', { agentId, projectPath })
      await window.open(warm.id)
      await window.until(() => ['ready', 'error'].includes(window.summary(warm.id)?.status ?? ''), 180_000 as never)
      say(`${agentId}: first start without a proxy: ${window.summary(warm.id)?.status}`)
    }
    pac = 'PROXY 127.0.0.1:1'
    if (agentId === 'claude-code') {
      // A new host, so that no process from before is used again.
      await host.stop()
      host = await start()
      window = host.connect()
      projectPath = (await window.request('projects.add', { path: host.project })).path
    }
    await new Promise((r) => setTimeout(r, 1_200))
    const from = Date.now()
    const { id } = await window.request('sessions.create', { agentId: agentId as 'codex', projectPath })
    await window.open(id)
    const asked = Date.now()
    say(`${agentId}: session made in ${((asked - from) / 1000).toFixed(1)} s, now asking`)
    await window.request('sessions.prompt', { sessionId: id, content: [{ type: 'text', text: 'hi' }] }).catch((error) => say(`${agentId}: prompt refused ${JSON.stringify(error)}`))
    let last = ''
    let seen = 0
    for (;;) {
      const s = window.summary(id) as unknown as Record<string, unknown> | undefined
      const health = await window.request('proxy.status', undefined as never)
      const now = JSON.stringify({ status: s?.status, modelWait: s?.modelWait && { ...(s.modelWait as object), since: undefined, nextRetryAt: undefined }, error: s?.error, card: health && { state: (health as { state: string }).state, url: (health as { proxyUrl: string }).proxyUrl } })
      const at = ((Date.now() - asked) / 1000).toFixed(1)
      if (now !== last) say(`${agentId} ${at} s ${(last = now)}`)
      const entries = window.entries(id)
      for (const entry of entries.slice(seen)) if (entry.kind !== 'user') say(`${agentId} ${at} s entry ${JSON.stringify(entry).slice(0, 500)}`)
      seen = entries.length
      const idle = ['ready', 'error', 'idle', 'auth_required'].includes(String(s?.status))
      if ((idle && Date.now() - from > 8_000 && entries.length > 1) || Date.now() - from > (agentId === 'codex' ? 60_000 : 280_000)) break
      await new Promise((r) => setTimeout(r, 250))
    }
    say(`${agentId}: over after ${((Date.now() - from) / 1000).toFixed(1)} s`)
  })
})
