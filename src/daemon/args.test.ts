import { describe, expect, it } from 'vitest'
import { parseAgentsCommand } from './agents-cli'
import { parseCommand } from './args'
import { LOG_PROCESSES, noRecordsText } from './logs'

const ssh = (target: string) => parseCommand(['hosts', 'ssh', target])

describe('kettu hosts ssh', () => {
  it('refuses an empty user or host before anything starts', () => {
    for (const target of ['@host', 'user@', '@', ':22', 'user@:22', '@host:22', 'user@:x']) {
      expect(ssh(target), target).toEqual({
        kind: 'usage',
        message: 'That is not a valid SSH target',
      })
    }
  })

  it('refuses a port that is not a number from 1 to 65535', () => {
    for (const target of [
      'user@host:notaport',
      'user@host:',
      'user@host:22x',
      'user@host:0',
      'user@host:99999',
      'user@[::1]:x',
      'user@[::1]:0',
      'user@[::1]:99999',
      'user@[::1]:',
    ]) {
      expect(ssh(target), target).toEqual({
        kind: 'usage',
        message: 'SSH port must be a number from 1 to 65535',
      })
    }
  })

  it('refuses the same mistakes in an ssh:// address', () => {
    for (const target of ['ssh://u@h:x', 'ssh://u@h:99999', 'ssh://u@h:', 'ssh://[::1]:0']) {
      expect(ssh(target), target).toEqual({
        kind: 'usage',
        message: 'SSH port must be a number from 1 to 65535',
      })
    }
    for (const target of ['ssh://u@h/path', 'ssh://u@', 'ssh://@h', 'ssh://h:22:22', 'ssh://::1']) {
      expect(ssh(target), target).toEqual({
        kind: 'usage',
        message: 'That is not a valid SSH target',
      })
    }
  })

  it('takes a host, an alias, an IPv6 address and a port', () => {
    for (const target of [
      'host',
      'my-alias',
      'user@host',
      '::1',
      'user@fe80::1',
      'ssh://host',
      'ssh://user@host:2222',
      'ssh://user@host/',
      'ssh://user@[::1]:22',
    ]) {
      expect(ssh(target), target).toEqual({ kind: 'hosts-ssh', address: { target } })
    }
    expect(ssh('user@[::1]')).toEqual({
      kind: 'hosts-ssh',
      address: { target: 'user@::1' },
    })
    expect(ssh('user@[::1]:22')).toEqual({
      kind: 'hosts-ssh',
      address: { target: 'user@::1', sshPort: 22 },
    })
    expect(ssh('[::1]:2222')).toEqual({
      kind: 'hosts-ssh',
      address: { target: '::1', sshPort: 2222 },
    })
    expect(parseCommand(['hosts', 'ssh', 'user@[::1]', '--port', '2222'])).toEqual({
      kind: 'hosts-ssh',
      address: { target: 'user@::1', sshPort: 2222 },
    })
    expect(parseCommand(['hosts', 'ssh', 'user@[::1]:2222', '--port', '22'])).toEqual({
      kind: 'usage',
      message: 'Specify the SSH port once, either in target:port or --port',
    })
    for (const bad of ['user@[::1]junk', 'user@[::1', 'user@[host]:22']) {
      expect(ssh(bad), bad).toEqual({
        kind: 'usage',
        message: 'That is not a valid SSH target',
      })
    }
    expect(ssh('user@host:2222')).toEqual({
      kind: 'hosts-ssh',
      address: { target: 'user@host', sshPort: 2222 },
    })
  })
})

describe('kettu direct listen', () => {
  it('refuses comma-joined interface names', () => {
    for (const arg of ['lo,eth0', 'eth0,,lo', ',', 'lo,']) {
      const parsed = parseCommand(['direct', 'listen', arg])
      expect(parsed.kind, arg).toBe('usage')
    }
    expect(parseCommand(['direct', 'listen', 'lo', 'eth0'])).toEqual({
      kind: 'direct-listen',
      listen: [{ interface: 'lo' }, { interface: 'eth0' }],
    })
  })
})

describe('kettu logs --process', () => {
  const logs = (...options: string[]) => parseCommand(['logs', ...options])

  it('refuses an unknown name and lists the known ones, as --level does', () => {
    for (const name of ['nosuchproc', '', 'Daemon']) {
      expect(logs('--process', name), name).toEqual({
        kind: 'usage',
        message:
          'The process is daemon, agent-host, remote-host, terminal-host, plugin-host or ' +
          `device-host, not '${name}'`,
      })
    }
    expect(logs('--level', 'bogus')).toMatchObject({ kind: 'usage' })
  })

  it('takes every process that logs into the folder', () => {
    for (const name of LOG_PROCESSES) {
      expect(logs('--process', name)).toMatchObject({ kind: 'logs', process: name })
    }
    expect(logs()).toMatchObject({ kind: 'logs', process: null })
  })

  it('says so when a known process has no records', () => {
    const all = { process: null, level: null, op: null, since: null, until: null }
    expect(noRecordsText(all)).toBeNull()
    expect(noRecordsText({ ...all, process: 'daemon' })).toBe('No records from daemon.')
    expect(noRecordsText({ ...all, process: 'daemon', since: 1 })).toBe(
      'No records from daemon match the other options.',
    )
  })
})

describe('CLI validation error escaping and truncation', () => {
  const hasRawControl = (text: string): boolean => {
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i)
      if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true
    }
    return false
  }

  it('escapes control characters, OSC sequences, and newlines in echoed arguments', () => {
    const cases: Array<readonly string[]> = [
      ['\x1b[2J\x1b[Hcleared'],
      ['logs', '--level', '\x1b]8;;https://example.invalid\x07click\x1b]8;;\x07'],
      ['foo\nsecond-line'],
      ['--bad\r\x08\x7f\u009bopt'],
    ]
    for (const argv of cases) {
      const parsed = parseCommand(argv)
      expect(parsed.kind, JSON.stringify(argv)).toBe('usage')
      if (parsed.kind === 'usage') {
        expect(hasRawControl(parsed.message), parsed.message).toBe(false)
        expect(parsed.message).not.toContain('\n')
      }
    }
    const clearCmd = parseCommand(['\x1b[2J\x1b[Hcleared'])
    expect(clearCmd).toEqual({
      kind: 'usage',
      message: "Unknown command '\\x1b[2J\\x1b[Hcleared'",
    })
    const newlineCmd = parseCommand(['foo\nsecond-line'])
    expect(newlineCmd).toEqual({
      kind: 'usage',
      message: "Unknown command 'foo\\nsecond-line'",
    })
  })

  it('truncates oversized echoed arguments in validation errors', () => {
    const huge = 'a'.repeat(100_000)
    const parsed = parseCommand([huge])
    expect(parsed.kind).toBe('usage')
    if (parsed.kind === 'usage') {
      expect(parsed.message.length).toBeLessThan(150)
      expect(parsed.message).toContain('...')
    }
    const agentsParsed = parseAgentsCommand([`\x1b[31m${huge}`])
    expect(agentsParsed.kind).toBe('usage')
    if (agentsParsed.kind === 'usage') {
      expect(hasRawControl(agentsParsed.message)).toBe(false)
      expect(agentsParsed.message.length).toBeLessThan(150)
      expect(agentsParsed.message).toContain('...')
    }
  })

  it('parses perf on/off and validates --minutes bounds', () => {
    expect(parseCommand(['perf', 'on'])).toEqual({ kind: 'perf', on: true })
    expect(parseCommand(['perf', 'on', '--minutes', '45'])).toEqual({
      kind: 'perf',
      on: true,
      minutes: 45,
    })
    expect(parseCommand(['perf', 'on', '--minutes=120'])).toEqual({
      kind: 'perf',
      on: true,
      minutes: 120,
    })
    expect(parseCommand(['perf', 'off'])).toEqual({ kind: 'perf', on: false })
    expect(parseCommand(['perf'])).toMatchObject({ kind: 'usage' })
    expect(parseCommand(['perf', 'on', '--minutes', '0'])).toMatchObject({ kind: 'usage' })
    expect(parseCommand(['perf', 'on', '--minutes', '1441'])).toMatchObject({ kind: 'usage' })
    expect(parseCommand(['perf', 'off', '--minutes', '10'])).toMatchObject({ kind: 'usage' })
  })
})
