import { describe, expect, it } from 'vitest'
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
