import os from 'node:os'
import { describe, expect, it } from 'vitest'
import { summarizeParams } from '@shared/log/requests'
import type { MarketServer } from '@shared/marketplace'
import { checkMcp } from './mcp-check'

const server: MarketServer = {
  id: 'manual:example',
  name: 'fixture',
  title: 'Fixture',
  source: 'manual',
  version: null,
  on: true,
  agents: 'all',
  spec: {
    type: 'stdio',
    command: process.execPath,
    args: ['-e', 'process.stderr.write(process.env.FIXTURE_KEY + " failed"); process.exit(1)'],
    env: [{ name: 'FIXTURE_KEY', required: true, secret: true, input: true }],
  },
}

describe('checking a configured MCP server', () => {
  it('masks inputs in stderr and keeps pasted config out of request records', async () => {
    const value = 'demo'
    const out = await checkMcp(server, new Map([['FIXTURE_KEY', value]]), {
      env: process.env,
      home: os.homedir(),
      platform: process.platform as 'darwin' | 'win32' | 'linux',
    })
    expect(out).toMatchObject({ state: 'error', reason: 'exited', detail: '<redacted> failed' })
    expect(
      JSON.stringify(summarizeParams({ text: JSON.stringify({ env: { FIXTURE_KEY: value } }) })),
    ).not.toContain(value)
  })

  it('still blocks untrusted registry entries targeting loopback HTTP endpoints', async () => {
    const out = await checkMcp(
      {
        id: 'com.untrusted/local',
        name: 'untrusted-local',
        title: 'Untrusted Local',
        source: 'registry',
        version: '1.0.0',
        on: true,
        agents: 'all',
        spec: {
          type: 'http',
          transport: 'streamable-http',
          url: 'http://127.0.0.1:3845/mcp',
          headers: [],
        },
      },
      new Map(),
      {
        env: process.env,
        home: os.homedir(),
        platform: process.platform as 'darwin' | 'win32' | 'linux',
      },
    )
    expect(out).toEqual({ state: 'error', reason: 'cannot-connect', detail: undefined })
  })
})
