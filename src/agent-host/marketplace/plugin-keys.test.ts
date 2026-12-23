import { describe, expect, it } from 'vitest'
import type { MarketServer, McpSpec } from '@shared/marketplace'
import { pluginItemId } from '@shared/plugins'
import { withPluginSecrets } from './plugin-keys'
import {
  ALL_TRANSPORTS,
  libraryServers,
  serverCommand,
  serverHeaders,
  serverMasker,
} from './servers'

const MINE = 'p000000000001'
const OTHER = 'p000000000002'
const HELD: Record<string, Record<string, string>> = {
  [MINE]: { token: 'mine-${HOME}-{{secret:more}}', more: 'more-of-mine', pem: 'one\ntwo' },
  [OTHER]: { token: 'the-key-of-another', theirs: 'only-theirs' },
}
const secret = (pluginId: string, key: string) => HELD[pluginId]?.[key] ?? null
const shell = { env: { HOME: '/home/me' }, platform: 'linux' as const }

function server(spec: McpSpec, more: Partial<MarketServer> = {}): MarketServer {
  return {
    id: pluginItemId(MINE, 'web'),
    name: 'web',
    title: 'web',
    source: 'plugin',
    version: null,
    agents: 'all',
    on: true,
    spec,
    ...more,
  }
}
const http = (value: string): McpSpec => ({
  type: 'http',
  transport: 'streamable-http',
  url: 'https://example.com/mcp',
  headers: [{ name: 'Authorization', value }],
})
const stdio = (value: string): McpSpec => ({
  type: 'stdio',
  command: 'server',
  args: ['--plain'],
  env: [{ name: 'KEY', value }],
})
const keysOf = (item: MarketServer) => withPluginSecrets(new Map(), [item], secret)
const sent = (item: MarketServer) => serverHeaders(item, keysOf(item), shell).Authorization

describe('the secrets of a plugin its servers name', () => {
  it('are filled in once, beside the variables of the user', () => {
    expect(sent(server(http('Bearer {{secret:more}}')))).toBe('Bearer more-of-mine')
    expect(sent(server(http('${HOME} {{secret:token}}')))).toBe(
      '/home/me mine-${HOME}-{{secret:more}}',
    )
    const item = server(stdio('{{secret:more}}'))
    expect(serverCommand(item, keysOf(item), {}, undefined, 'linux')).toMatchObject({
      args: ['--plain'],
      env: { KEY: 'more-of-mine' },
    })
  })

  it('are never those of another plugin, nor given to a server from elsewhere', () => {
    expect(() => sent(server(http('{{secret:theirs}}')))).toThrow('waiting for a secret')
    const manual = server(http('{{secret:token}}'), { source: 'manual', id: 'manual:1' })
    expect(sent(manual)).toBe('{{secret:token}}')
    const posing = server(http('{{secret:token}}'), { source: 'manual' })
    expect(keysOf(posing).size).toBe(0)
  })

  it('leave out a value no header can carry, without quoting it', () => {
    let error = ''
    try {
      sent(server(http('Bearer {{secret:pem}}')))
    } catch (thrown) {
      error = String(thrown)
    }
    expect(error).toContain('pem')
    expect(error).not.toContain('one')
  })

  it('never reach an agent, even one that starts its servers itself', () => {
    const item = server(stdio('{{secret:more}}'), { run: { mode: 'agent' } })
    const router = { origin: 'http://127.0.0.1:1', token: 'session', allow: () => undefined }
    const given = (transports: object, options: object) =>
      libraryServers(
        [item],
        keysOf(item),
        'fake-agent',
        { ...ALL_TRANSPORTS, ...transports },
        {
          platform: 'linux',
          ...options,
        },
      )
    const all = [
      given({}, { router }),
      given({ mcpHttp: false }, { router, bridge: '/kettu-bridge' }),
      given({ mcpHttp: false }, { router }),
      given({}, {}),
    ]
    expect(all.map((entries) => entries.length)).toEqual([1, 1, 0, 0])
    expect(JSON.stringify(all)).not.toContain('more-of-mine')
  })

  it('are masked in what the server prints', () => {
    const item = server(stdio('x {{secret:more}}'))
    expect(serverMasker(item, keysOf(item), undefined, shell)('key more-of-mine!')).toBe(
      'key <redacted>!',
    )
  })
})
