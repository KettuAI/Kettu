import { describe, expect, it } from 'vitest'
import { parseCommand } from './args'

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
    ]) {
      expect(ssh(target), target).toEqual({
        kind: 'usage',
        message: 'SSH port must be a number from 1 to 65535',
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
      'user@[::1]',
      'user@[::1]:22',
      'ssh://host',
      'ssh://user@host:2222',
    ]) {
      expect(ssh(target), target).toEqual({ kind: 'hosts-ssh', address: { target } })
    }
    expect(ssh('user@host:2222')).toEqual({
      kind: 'hosts-ssh',
      address: { target: 'user@host', sshPort: 2222 },
    })
  })
})
