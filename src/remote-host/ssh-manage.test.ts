import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { HostPairingState } from '@shared/remote/hosts'
import { generateKeyPair } from '@shared/remote/noise'
import { HostClient } from './client'
import { HostStore } from './hosts'

const log = (): void => {}
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-ssh-manage-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const keyText = async (): Promise<string> =>
  Buffer.from((await generateKeyPair()).publicKey).toString('base64')

/**
 * An ssh that answers the setup script for each machine as its daemon would: `same` and `alias`
 * reach the host's daemon, `other` another daemon, `bare` a machine without Kettu, and `down`
 * nothing at all.
 */
function fakeSsh(dir: string, hostKey: string, otherKey: string) {
  const script = path.join(dir, 'ssh.cjs')
  writeFileSync(
    script,
    `
const args = process.argv.slice(2)
const target = args[args.indexOf('--') + 1]
process.stdin.resume()
process.stdin.on('end', () => {
  const host = (publicKey) => JSON.stringify({ publicKey, name: 'devbox', platform: 'linux', version: '0.1.9', port: 41234 })
  const say = (lines) => process.stdout.write(lines.map((line) => 'kettu-ssh ' + line + '\\n').join(''))
  if (target === 'down') {
    process.stderr.write('ssh: connect to host down port 22: Connection refused\\n')
    process.exit(255)
  }
  if (target === 'bare') say(['system Linux x86_64'])
  else say(['system Linux x86_64', 'version 0.1.9', 'host ' + host(target === 'other' ? ${JSON.stringify(otherKey)} : ${JSON.stringify(hostKey)})])
  process.exit(0)
})
`,
  )
  return { command: process.execPath, args: [script] }
}

async function setup() {
  const dir = tempDir()
  const hostKey = await keyText()
  const otherKey = await keyText()
  const hosts = await HostStore.load(dir, log)
  const host = await hosts.add({
    publicKey: hostKey,
    name: 'devbox',
    platform: 'linux',
    version: '0.1.9',
    addresses: [],
    deviceName: 'Laptop',
    ssh: { target: 'same', port: 41000 },
  })
  const client = new HostClient({
    key: await generateKeyPair(),
    hosts,
    client: { kind: 'desktop', version: '0.1.10', platform: 'macOS 26.1' },
    name: () => 'Laptop',
    changed: () => {},
    pairing: () => {},
    log,
    ssh: fakeSsh(dir, hostKey, otherKey),
    networkCheckMs: null,
  })
  cleanups.push(() => client.stop())
  return { hosts, id: host!.id, client }
}

describe('changing the SSH address of a host', () => {
  it('takes another address that reaches the same daemon, with its port there', async () => {
    const t = await setup()
    const address = { target: 'alias', sshPort: 2222, identityFile: '/keys/dev' }
    expect(await t.client.manageSsh(t.id, { kind: 'address', address })).toEqual({ ok: true })
    expect(t.hosts.get(t.id)?.ssh).toEqual({ ...address, port: 41234 })
  })

  it('refuses an address whose daemon has another key, keeping the old one', async () => {
    const t = await setup()
    const result = await t.client.manageSsh(t.id, {
      kind: 'address',
      address: { target: 'other' },
    })
    expect(result).toEqual({ ok: false, reason: 'other_host' })
    expect(t.hosts.get(t.id)?.ssh).toEqual({ target: 'same', port: 41000 })
  })

  it('refuses a machine without Kettu, and keeps the old address when ssh fails', async () => {
    const t = await setup()
    expect(
      await t.client.manageSsh(t.id, { kind: 'address', address: { target: 'bare' } }),
    ).toEqual({ ok: false, reason: 'other_host' })
    const down = await t.client.manageSsh(t.id, { kind: 'address', address: { target: 'down' } })
    expect(down).toMatchObject({ ok: false, reason: 'ssh_unreachable' })
    expect(t.hosts.get(t.id)?.ssh).toEqual({ target: 'same', port: 41000 })
  })
})

function updateFakeSsh(
  dir: string,
  hostKey: string,
  options: {
    diskVersion: string
    runningVersion: string
    jsonService?: boolean
    legacyService?: '0' | '1'
    installExit?: number
    installOutput?: string
  },
) {
  const script = path.join(dir, 'ssh-update.cjs')
  writeFileSync(
    script,
    `
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => {
  if (input.includes('kettu-ssh system')) {
    const host = {
      publicKey: ${JSON.stringify(hostKey)},
      name: 'devbox',
      platform: 'linux',
      version: ${JSON.stringify(options.runningVersion)},
      port: 41234,
      ...(${JSON.stringify(options.jsonService)} !== undefined ? { service: ${JSON.stringify(options.jsonService)} } : {}),
    }
    const lines = [
      'system Linux x86_64',
      'version ' + ${JSON.stringify(options.diskVersion)},
      'host ' + JSON.stringify(host),
    ]
    const legacy = ${JSON.stringify(options.legacyService ?? null)}
    if (legacy !== null) lines.push('service ' + legacy)
    process.stdout.write(lines.map((line) => 'kettu-ssh ' + line + '\\n').join(''))
    process.exit(0)
  }
  const output = ${JSON.stringify(options.installOutput ?? 'Installed the Kettu daemon 0.1.10\\n')}
  process.stdout.write(output)
  process.exit(${options.installExit ?? 0})
})
`,
  )
  return { command: process.execPath, args: [script] }
}

async function setupUpdate(
  target: string,
  options: Parameters<typeof updateFakeSsh>[2],
  onPairing: (state: HostPairingState) => void = () => {},
) {
  const dir = tempDir()
  const hostKey = await keyText()
  let installCalls = 0
  const hosts = await HostStore.load(dir, log)
  const host = await hosts.add({
    publicKey: hostKey,
    name: 'devbox',
    platform: 'linux',
    version: '0.1.9',
    addresses: [],
    deviceName: 'Laptop',
    ssh: { target, port: 41000 },
  })
  const client = new HostClient({
    key: await generateKeyPair(),
    hosts,
    client: { kind: 'desktop', version: '0.1.10', platform: 'macOS 26.1' },
    name: () => 'Laptop',
    changed: () => {},
    pairing: (_, state) => onPairing(state),
    log,
    ssh: updateFakeSsh(dir, hostKey, options),
    installScript: async () => {
      installCalls++
      return '#!/bin/sh\n'
    },
    networkCheckMs: null,
  })
  cleanups.push(() => client.stop())
  return { client, id: host!.id, installCalls: () => installCalls }
}

describe('updating a host over SSH', () => {
  it('refuses to update a legacy foreground daemon without running the installer', async () => {
    const t = await setupUpdate('fg-legacy', {
      diskVersion: '0.1.9',
      runningVersion: '0.1.9',
      legacyService: '0',
    })

    expect(await t.client.manageSsh(t.id, { kind: 'update' })).toEqual({
      ok: false,
      reason: 'update_foreground',
    })
    expect(t.installCalls()).toBe(0)
  })

  it('refuses a half-updated foreground daemon whose disk binary already matches desktop', async () => {
    const t = await setupUpdate('fg-half', {
      diskVersion: '0.1.10',
      runningVersion: '0.1.9',
      jsonService: false,
    })

    expect(await t.client.manageSsh(t.id, { kind: 'update' })).toEqual({
      ok: false,
      reason: 'update_foreground',
    })
    expect(t.installCalls()).toBe(0)
  })

  it('succeeds without installing when a foreground daemon is already at the target version', async () => {
    const t = await setupUpdate('fg-current', {
      diskVersion: '0.1.10',
      runningVersion: '0.1.10',
      jsonService: false,
    })

    expect(await t.client.manageSsh(t.id, { kind: 'update' })).toEqual({ ok: true })
    expect(t.installCalls()).toBe(0)
  })

  it('runs the installer for a service daemon even when disk is newer than the running process', async () => {
    const t = await setupUpdate('svc-half', {
      diskVersion: '0.1.10',
      runningVersion: '0.1.9',
      jsonService: true,
    })

    expect(await t.client.manageSsh(t.id, { kind: 'update' })).toEqual({ ok: true })
    expect(t.installCalls()).toBe(1)
  })

  it('returns ssh_install with output when updating a service daemon fails', async () => {
    const t = await setupUpdate('svc-fail', {
      diskVersion: '0.1.9',
      runningVersion: '0.1.9',
      legacyService: '1',
      installExit: 1,
      installOutput: 'kettu install: Could not set up the service for 0.1.10; kept 0.1.9\n',
    })

    expect(await t.client.manageSsh(t.id, { kind: 'update' })).toEqual({
      ok: false,
      reason: 'ssh_install',
      detail: 'kettu install: Could not set up the service for 0.1.10; kept 0.1.9',
    })
  })

  it('skips installing when adding a machine whose older daemon runs in the foreground', async () => {
    const states: HostPairingState[] = []
    let settle!: () => void
    const reachedOpening = new Promise<void>((resolve) => {
      settle = resolve
    })
    const t = await setupUpdate(
      'fg-add',
      {
        diskVersion: '0.1.9',
        runningVersion: '0.1.9',
        legacyService: '0',
      },
      (state) => {
        states.push(state)
        if (state.state === 'ssh' && state.step === 'opening') settle()
      },
    )

    t.client.addSsh(1, { target: 'fg-add' }, 'MacBookPro')
    await reachedOpening
    t.client.closePairing(1)

    expect(t.installCalls()).toBe(0)
    expect(states.some((s) => s.state === 'ssh' && s.step === 'updating')).toBe(false)
    expect(states).toContainEqual({ state: 'ssh', step: 'adding' })
    expect(states).toContainEqual({ state: 'ssh', step: 'opening' })
  })
})
