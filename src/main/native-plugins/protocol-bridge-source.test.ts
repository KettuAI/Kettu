// Which release's protocol bridge a new release ships, and that only files its signed manifest
// lists are taken.

import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildAndSignNativePluginsManifest,
  PROTOCOL_BRIDGE_TARGETS,
  protocolBridgeAssetName,
} from '../../../tools/workflow/build-native-plugins-manifest.mjs'
import {
  checkBridgeFiles,
  planBridge,
  previousRelease,
  type BridgeSource,
  type ReleaseInfo,
} from '../../../tools/workflow/protocol-bridge-source.mjs'
import { exportRawEd25519PublicKey } from './manifest'

const release = (tag: string, more: Partial<ReleaseInfo> = {}): ReleaseInfo => ({
  tag,
  name: `Kettu ${tag.slice(1)}`,
  draft: false,
  assetCount: 30,
  ...more,
})

describe('the previous release', () => {
  const previous = (releases: ReleaseInfo[], version?: string) =>
    previousRelease(releases, version).previous?.tag

  it('is the highest published version below the new one, whatever the order', () => {
    const releases = ['v0.1.9', 'v0.1.100', 'v0.1.99', 'plugin-api-v2.0.0'].map((tag) =>
      release(tag),
    )
    expect(previous(releases, '0.1.101')).toBe('v0.1.100')
    expect(previous(releases, '0.1.100')).toBe('v0.1.99')
    expect(previous(releases)).toBe('v0.1.100')
    expect(previous([])).toBeUndefined()
  })

  it('is no draft and no withdrawn release', () => {
    const releases = [
      release('v0.1.4', { draft: true }),
      release('v0.1.3', { assetCount: 0 }),
      release('v0.1.2', { name: 'Kettu 0.1.2 (Withdrawn, use v0.1.3)' }),
      release('v0.1.1'),
    ]
    expect(previous(releases, '0.1.5')).toBe('v0.1.1')
  })
})

describe('the plan for the bridge', () => {
  const plan = (current: BridgeSource, sources: Record<string, BridgeSource | null>) =>
    planBridge({
      releases: [release('v0.1.3', { assetCount: 0 }), release('v0.1.2'), release('v0.1.1')],
      version: '0.1.4',
      current,
      readSource: (tag) => sources[tag] ?? null,
    })
  const before = { 'v0.1.2': { tree: 'a', version: '0.1.1' } }

  it('takes the files of the previous release when nothing changed', () => {
    expect(plan({ tree: 'a', version: '0.1.1' }, before).tag).toBe('v0.1.2')
  })

  it('builds a changed bridge with a raised version', () => {
    expect(plan({ tree: 'b', version: '0.1.10' }, before).tag).toBeNull()
  })

  it.each(['0.1.1', '0.1.0'])('stops on a changed bridge with version %s', (version) => {
    expect(() => plan({ tree: 'b', version }, before)).toThrow(/changed since v0\.1\.2/)
  })

  it('stops when a withdrawn release had this version with another source', () => {
    const sources = { ...before, 'v0.1.3': { tree: 'b', version: '0.1.2' } }
    expect(() => plan({ tree: 'c', version: '0.1.2' }, sources)).toThrow(/withdrawn v0\.1\.3/)
    expect(plan({ tree: 'b', version: '0.1.2' }, sources).tag).toBeNull()
  })

  it('stops when the previous source cannot be read', () => {
    expect(() => plan({ tree: 'a', version: '0.1.1' }, {})).toThrow(/Could not read/)
  })
})

describe('the files of the previous release', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const key = exportRawEd25519PublicKey(publicKey)
  const names = PROTOCOL_BRIDGE_TARGETS.map((target) => protocolBridgeAssetName('0.1.1', ...target))
  let dir: string
  let files: Map<string, Buffer>

  /** The files a release run would publish, with its signed manifest. */
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-bridge-source-'))
    for (const name of names) {
      await writeFile(join(dir, name), `program ${name}`)
      const meta = { notarized: true, signingIdentity: 'Kettu Test · Team ABCDEFGHIJ' }
      if (name.includes('darwin')) {
        await writeFile(join(dir, `${name}.meta.json`), JSON.stringify(meta))
      }
    }
    files = new Map()
    for (const name of names) files.set(name, await readFile(join(dir, name)))
    files.set('native-plugins-manifest.json', manifest())
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  function manifest(version = '0.1.2', signer = privateKey, signerKey = key): Buffer {
    const signed = buildAndSignNativePluginsManifest({
      version,
      privateKeyPem: signer.export({ type: 'pkcs8', format: 'pem' }).toString(),
      publicKeyRawBase64: signerKey,
      protocolBridgeDir: dir,
      protocolBridgeVersion: '0.1.1',
    })
    return Buffer.from(JSON.stringify(signed))
  }

  const check = (bridgeVersion = '0.1.1') =>
    checkBridgeFiles({
      tag: 'v0.1.2',
      bridgeVersion,
      needsNotarized: true,
      readFile: (name) => files.get(name),
      keys: [key],
    })

  it('are all six, with how the macOS ones were signed', () => {
    const taken = check()
    expect(taken.map(({ name }) => name)).toEqual(names)
    for (const { name, bytes, meta } of taken) {
      expect(bytes).toEqual(files.get(name))
      expect(meta).toEqual(
        name.includes('darwin')
          ? { notarized: true, signingIdentity: 'Kettu Test · Team ABCDEFGHIJ' }
          : null,
      )
    }
  })

  it('are refused when one is missing or not what the manifest lists', () => {
    files.set(names[3]!, Buffer.from('another program'))
    expect(() => check()).toThrow(`${names[3]} is not the file`)
    files.delete(names[3]!)
    expect(() => check()).toThrow(`${names[3]} is missing`)
  })

  it('are refused with a manifest that is changed, of another key or of another release', () => {
    const name = 'native-plugins-manifest.json'
    const changed = JSON.parse(files.get(name)!.toString()) as { plugins: { sha256: string }[] }
    changed.plugins[0]!.sha256 = '0'.repeat(64)
    files.set(name, Buffer.from(JSON.stringify(changed)))
    expect(() => check()).toThrow('no release key signed its manifest')

    const other = generateKeyPairSync('ed25519')
    const otherKey = exportRawEd25519PublicKey(other.publicKey)
    files.set(name, manifest('0.1.2', other.privateKey, otherKey))
    expect(() => check()).toThrow('no release key signed its manifest')

    files.set(name, manifest('0.1.1'))
    expect(() => check()).toThrow('is for Kettu 0.1.1')

    files.set(name, Buffer.from('<html>'))
    expect(() => check()).toThrow('not a JSON object')
  })

  it('are refused when they are another bridge version', () => {
    expect(() => check('0.1.2')).toThrow('lists version 0.1.1')
  })

  it('are refused in a signed run when the macOS ones were not notarized', async () => {
    await rm(join(dir, `${names[0]}.meta.json`))
    files.set('native-plugins-manifest.json', manifest())
    expect(() => check()).toThrow(`${names[0]} is not notarized`)
  })
})
