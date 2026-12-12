import { describe, expect, it } from 'vitest'
import type { AppCommand } from '@shared/ipc'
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

  it('ignores non-provider kettu URLs without dispatching a command', () => {
    const commands: AppCommand[] = []
    const dispatcher = createDeepLinkDispatcher({
      isQuitting: () => false,
      registerSecret: () => {},
      sendCommand: (c) => commands.push(c),
      log: { info: () => {}, warn: () => {} },
    })
    dispatcher.markReady()

    expect(dispatcher.handle('kettu://artifact/art_01M8YG41KWYR99RSENN8EMKZHW')).toBe(false)
    expect(commands).toEqual([])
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
