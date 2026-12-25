import { describe, expect, it } from 'vitest'
import type { AppCommand } from '@shared/ipc'
import { findKettuDeepLinkInArgv } from '@shared/provider-links'
import {
  createDeepLinkDispatcher,
  registerDeepLinkArgvSecrets,
  registerKettuProtocolClient,
} from './deep-link'

describe('registerKettuProtocolClient', () => {
  it('skips OS registration in development runs', () => {
    const calls: string[] = []
    const ok = registerKettuProtocolClient({
      isPackaged: false,
      setAsDefaultProtocolClient(scheme) {
        calls.push(scheme)
        return true
      },
    })
    expect(ok).toBe(false)
    expect(calls).toEqual([])
  })

  it('registers kettu scheme in packaged builds', () => {
    const calls: string[] = []
    const ok = registerKettuProtocolClient({
      isPackaged: true,
      setAsDefaultProtocolClient(scheme) {
        calls.push(scheme)
        return true
      },
    })
    expect(ok).toBe(true)
    expect(calls).toEqual(['kettu'])
  })
})

describe('createDeepLinkDispatcher', () => {
  it('registers secrets before logging, redacts URL in logs, and queues cold-start links', () => {
    const events: string[] = []
    const secrets: string[] = []
    const logs: Array<{ level: string; message: string; meta?: Record<string, unknown> }> = []
    const commands: AppCommand[] = []

    const dispatcher = createDeepLinkDispatcher({
      isQuitting: () => false,
      registerSecret(secret) {
        events.push('secret')
        secrets.push(secret)
      },
      sendCommand(command) {
        events.push('command')
        commands.push(command)
      },
      log: {
        info(message, meta) {
          events.push('log')
          logs.push({ level: 'info', message, meta })
        },
        warn(message, meta) {
          events.push('log')
          logs.push({ level: 'warn', message, meta })
        },
      },
    })

    const secretKey = 'sk-super-secret-value-123456'
    const handled = dispatcher.handle(`kettu://provider/import?preset=deepseek#key=${secretKey}`)

    expect(handled).toBe(true)
    expect(secrets).toEqual([secretKey])
    expect(events).toEqual(['secret', 'log'])
    expect(commands).toEqual([])
    expect(JSON.stringify(logs)).not.toContain(secretKey)
    expect(logs[0]?.meta).toEqual({
      url: 'kettu://provider/import',
      mode: 'preset',
      hasKey: true,
    })

    dispatcher.markReady()
    expect(commands).toEqual([
      {
        kind: 'import-provider',
        draft: { presetId: 'deepseek', apiKey: secretKey },
      },
    ])
  })

  it('dispatches invalid provider import links with reason without leaking secrets', () => {
    const secrets: string[] = []
    const logs: unknown[] = []
    const commands: AppCommand[] = []

    const dispatcher = createDeepLinkDispatcher({
      isQuitting: () => false,
      registerSecret: (s) => secrets.push(s),
      sendCommand: (c) => commands.push(c),
      log: {
        info: (m, meta) => logs.push({ m, meta }),
        warn: (m, meta) => logs.push({ m, meta }),
      },
    })
    dispatcher.markReady()

    const handled = dispatcher.handle(
      'kettu://provider/import?baseUrl=javascript:alert(1)#key=sk-bad-link-key',
    )
    expect(handled).toBe(true)
    expect(secrets).toEqual(['sk-bad-link-key'])
    expect(JSON.stringify(logs)).not.toContain('sk-bad-link-key')
    expect(commands).toEqual([{ kind: 'import-provider-invalid', reason: 'invalid_endpoint' }])
  })

  it('ignores unsupported kettu URLs without dispatching a command', () => {
    const commands: AppCommand[] = []
    const dispatcher = createDeepLinkDispatcher({
      isQuitting: () => false,
      registerSecret: () => {},
      sendCommand: (c) => commands.push(c),
      log: { info: () => {}, warn: () => {} },
    })
    dispatcher.markReady()

    expect(dispatcher.handle('kettu://unknown/foo')).toBe(false)
    expect(commands).toEqual([])
  })

  it('routes valid artifact and request navigation deep links without logging hosts or places', () => {
    const logs: Array<{ level: string; message: string; meta?: Record<string, unknown> }> = []
    const commands: AppCommand[] = []
    const dispatcher = createDeepLinkDispatcher({
      isQuitting: () => false,
      registerSecret: () => {},
      sendCommand: (c) => commands.push(c),
      log: {
        info: (message, meta) => logs.push({ level: 'info', message, meta }),
        warn: (message, meta) => logs.push({ level: 'warn', message, meta }),
      },
    })

    const artifactId = 'art_01M8YG41KWYR99RSENN8EMKZHW'
    const remoteHost = '0123456789abcdef0123456789abcdef'
    expect(dispatcher.handle(`kettu://artifact/${artifactId}/section/private-plan`)).toBe(true)
    expect(dispatcher.handle(`kettu://request/${remoteHost}/req-0123456789ab`)).toBe(true)
    expect(commands).toEqual([])

    dispatcher.markReady()
    expect(commands).toEqual([
      {
        kind: 'open-artifact',
        artifactId,
        place: { kind: 'section', slug: 'private-plan' },
        fromDeepLink: true,
      },
      {
        kind: 'open-request',
        requestId: 'req-0123456789ab',
        hostId: remoteHost,
        fromDeepLink: true,
      },
    ])
    expect(JSON.stringify(logs)).not.toContain('private-plan')
    expect(JSON.stringify(logs)).not.toContain(remoteHost)
  })

  it('rejects malformed artifact and request links without dispatching commands', () => {
    const commands: AppCommand[] = []
    const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = []
    const dispatcher = createDeepLinkDispatcher({
      isQuitting: () => false,
      registerSecret: () => {},
      sendCommand: (c) => commands.push(c),
      log: {
        info: () => {},
        warn: (message, meta) => warnings.push({ message, meta }),
      },
    })
    dispatcher.markReady()

    expect(dispatcher.handle('kettu://artifact/art_bad')).toBe(false)
    expect(dispatcher.handle('kettu://artifact/art_01M8YG41KWYR99RSENN8EMKZHW?delete=true')).toBe(
      false,
    )
    expect(dispatcher.handle('kettu://request/not-a-request')).toBe(false)
    expect(dispatcher.handle('kettu://request/req-0123456789ab?approve=true')).toBe(false)
    expect(commands).toEqual([])
    expect(warnings).toHaveLength(4)
  })

  it('routes valid session and project navigation deep links without logging sensitive paths', () => {
    const logs: Array<{ level: string; message: string; meta?: Record<string, unknown> }> = []
    const commands: AppCommand[] = []
    const dispatcher = createDeepLinkDispatcher({
      isQuitting: () => false,
      registerSecret: () => {},
      sendCommand: (c) => commands.push(c),
      log: {
        info: (message, meta) => logs.push({ level: 'info', message, meta }),
        warn: (message, meta) => logs.push({ level: 'warn', message, meta }),
      },
    })

    const secretPath = '/Users/alice/private-customer-project'
    expect(dispatcher.handle('kettu://session/sess-42?host=0123456789abcdef0123456789abcdef')).toBe(
      true,
    )
    expect(dispatcher.handle(`kettu://project?path=${encodeURIComponent(secretPath)}`)).toBe(true)
    expect(commands).toEqual([])

    expect(dispatcher.handle('kettu://session/0123456789abcdef0123456789abcdef/sess-43')).toBe(true)

    dispatcher.markReady()
    expect(commands).toEqual([
      {
        kind: 'open-session',
        sessionId: 'sess-42',
        hostId: '0123456789abcdef0123456789abcdef',
        fromDeepLink: true,
      },
      {
        kind: 'open-project-target',
        path: secretPath,
      },
      {
        kind: 'open-session',
        sessionId: 'sess-43',
        hostId: '0123456789abcdef0123456789abcdef',
        fromDeepLink: true,
      },
    ])
    expect(JSON.stringify(logs)).not.toContain(secretPath)
    expect(JSON.stringify(logs)).not.toContain('0123456789abcdef0123456789abcdef')
  })

  it('rejects invalid or malicious navigation deep links safely without dispatching commands', () => {
    const commands: AppCommand[] = []
    const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = []
    const dispatcher = createDeepLinkDispatcher({
      isQuitting: () => false,
      registerSecret: () => {},
      sendCommand: (c) => commands.push(c),
      log: {
        info: () => {},
        warn: (message, meta) => warnings.push({ message, meta }),
      },
    })
    dispatcher.markReady()

    expect(dispatcher.handle('kettu://session/sess-1?prompt=rm+-rf')).toBe(false)
    expect(dispatcher.handle('kettu://project?path=../../etc/passwd')).toBe(false)
    expect(dispatcher.handle('kettu://project?path=/repo&run=true')).toBe(false)
    expect(commands).toEqual([])
    expect(warnings).toHaveLength(3)
  })
})

describe('a link to a Marketplace listing', () => {
  function dispatcher() {
    const commands: AppCommand[] = []
    const logs: string[] = []
    const log = (message: string, meta?: Record<string, unknown>) =>
      logs.push(JSON.stringify({ message, meta }))
    return {
      commands,
      logs,
      links: createDeepLinkDispatcher({
        isQuitting: () => false,
        registerSecret: () => {},
        sendCommand: (command) => commands.push(command),
        log: { info: log, warn: log },
      }),
    }
  }

  it('only opens its page, and a code never reaches the log', () => {
    const { links, commands, logs } = dispatcher()
    links.markReady()
    expect(links.handle('kettu://marketplace/@alex/weekly-report')).toBe(true)
    expect(links.handle('kettu://marketplace/s/8hQ2mK7xLpRt')).toBe(true)
    expect(commands).toEqual([
      { kind: 'open-marketplace-listing', address: '@alex/weekly-report' },
      { kind: 'open-marketplace-listing', address: 's/8hQ2mK7xLpRt' },
    ])
    expect(logs.join()).not.toContain('8hQ2mK7xLpRt')
  })

  it('waits for the window of an app the link started', () => {
    const { links, commands } = dispatcher()
    expect(links.handle('kettu://marketplace/@alex/weekly-report')).toBe(true)
    expect(commands).toEqual([])
    links.markReady()
    expect(commands).toEqual([{ kind: 'open-marketplace-listing', address: '@alex/weekly-report' }])
  })

  it('is found among the arguments Windows and Linux pass to a new or a second instance', () => {
    for (const argv of [
      ['C:\\Kettu\\Kettu.exe', 'kettu://marketplace/@alex/weekly-report'],
      ['/opt/Kettu/kettu', '--no-sandbox', 'kettu://marketplace/@alex/weekly-report'],
      [
        'Kettu.exe',
        '--allow-file-access-from-files',
        '--original-process-start-time=1',
        'kettu://marketplace/@alex/weekly-report',
      ],
    ]) {
      const { links, commands } = dispatcher()
      links.markReady()
      expect(links.handle(findKettuDeepLinkInArgv(argv) ?? '')).toBe(true)
      expect(commands).toEqual([
        { kind: 'open-marketplace-listing', address: '@alex/weekly-report' },
      ])
    }
  })

  it('is ignored in any other form', () => {
    const { links, commands, logs } = dispatcher()
    links.markReady()
    for (const url of [
      'kettu://marketplace',
      'kettu://marketplace/',
      'kettu://marketplace/@alex/weekly-report?install=1',
      'kettu://marketplace/@alex/weekly-report?version=1.0.0&source=web',
      'kettu://marketplace/@alex/weekly-report#install',
      'kettu://marketplace/@alex/weekly-report/install',
      'kettu://marketplace/@alex%2Fweekly-report',
      'kettu://marketplace/s/8hQ2mK7xLpRt?x',
      'kettu://marketplace.evil.com/@alex/weekly-report',
    ]) {
      expect(links.handle(url), url).toBe(false)
    }
    expect(commands).toEqual([])
    expect(logs.join()).not.toContain('8hQ2mK7xLpRt')
  })
})

describe('registerDeepLinkArgvSecrets', () => {
  it('registers secrets found in argv deep links', () => {
    const secrets: string[] = []
    registerDeepLinkArgvSecrets(
      ['Kettu.exe', '--flag', 'kettu://provider/import?preset=kimi#key=sk-argv-secret'],
      (s) => secrets.push(s),
    )
    expect(secrets).toEqual(['sk-argv-secret'])
  })
})
