import { BlockList, isIP } from 'node:net'
import vm from 'node:vm'
import type { ProxyConfig } from 'electron'
import { describe, expect, it } from 'vitest'
import { BYPASS_EXAMPLES, WRONG_RANGES } from '@shared/proxy-bypass.examples'
import { browserSessionProxy, sessionProxy } from './proxy'
import { withBypassRanges } from './proxy-bypass'

const PROXY = 'http://proxy.test:7890'

function pacAnswer(config: ProxyConfig, url: string): string {
  const [, script] = config.pacScript!.split('base64,')
  const context = vm.createContext({})
  vm.runInContext(Buffer.from(script!, 'base64').toString(), context)
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
  return vm.runInContext(
    `FindProxyForURL(${JSON.stringify(url)}, ${JSON.stringify(host)})`,
    context,
  ) as string
}

/** Whether Chromium goes direct, for the kinds of rule the examples leave to it: ranges alone. */
function goesDirect(config: ProxyConfig, url: string): boolean {
  if (config.pacScript) return pacAnswer(config, url) === 'DIRECT'
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
  const family = isIP(host)
  return (config.proxyBypassRules ?? '')
    .split(',')
    .filter(Boolean)
    .some((rule) => {
      const [address, prefix] = rule.split('/') as [string, string]
      // Chromium drops a rule it cannot read, such as one with brackets or a port.
      expect(isIP(address), rule).not.toBe(0)
      expect(prefix, rule).toMatch(/^\d+$/)
      if (family === 0) return false
      const range = new BlockList()
      range.addSubnet(address, Number(prefix), isIP(address) === 4 ? 'ipv4' : 'ipv6')
      return range.check(host, family === 4 ? 'ipv4' : 'ipv6')
    })
}

describe('address ranges in a session proxy', () => {
  it('sends the requests direct that the agent host does', () => {
    for (const { list, url, direct } of BYPASS_EXAMPLES) {
      const custom = sessionProxy({ mode: 'custom', url: PROXY, noProxy: list })
      expect(goesDirect(custom, url), `${list} ${url}`).toBe(direct)
      const variables = { HTTP_PROXY: PROXY, HTTPS_PROXY: PROXY, NO_PROXY: list }
      const environment = sessionProxy({ mode: 'environment' }, variables, 'linux')
      expect(goesDirect(environment, url), `NO_PROXY ${list} ${url}`).toBe(direct)
    }
  })

  it('leaves out the wrong ones, and touches no list without ranges', () => {
    const noProxy = [...WRONG_RANGES, 'localhost', '10.0.0.0/8'].join(',')
    expect(sessionProxy({ mode: 'custom', url: PROXY, noProxy }).proxyBypassRules).toBe(
      'localhost,10.0.0.0/8',
    )
    const plain = { proxyRules: PROXY, proxyBypassRules: 'localhost, .internal' }
    expect(withBypassRanges(plain)).toBe(plain)
  })

  it('names the proxy of each scheme in a script', () => {
    const variables = {
      HTTP_PROXY: 'http://plain.test:1',
      HTTPS_PROXY: 'socks5h://ann:secret@secure.test:2',
      NO_PROXY: '10.0.0.0/8:81',
    }
    const config = sessionProxy({ mode: 'environment' }, variables, 'linux')
    expect(pacAnswer(config, 'http://a.test/')).toBe('PROXY plain.test:1')
    expect(pacAnswer(config, 'https://a.test/')).toBe('SOCKS5 secure.test:2')
    expect(pacAnswer(config, 'wss://a.test/')).toBe('SOCKS5 secure.test:2')
    expect(Buffer.from(config.pacScript!.split('base64,')[1]!, 'base64').toString()).not.toContain(
      'secret',
    )
  })

  it("keeps the browser's own local addresses direct in a script", () => {
    const config = browserSessionProxy(
      { mode: 'environment' },
      { mode: 'custom', url: 'https://proxy.test:8443', noProxy: '10.0.0.0/8:81' },
    )
    for (const url of ['http://localhost:3000/', 'http://[::1]:3000/', 'http://app.test/']) {
      expect(pacAnswer(config, url), url).toBe('DIRECT')
    }
    expect(pacAnswer(config, 'http://a.example/')).toBe('HTTPS proxy.test:8443')
  })
})
