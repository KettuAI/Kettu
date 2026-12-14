import { generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { utils as sshUtils } from 'ssh2'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  inspectLocalSshKeyFile,
  inspectSshKeyHeader,
  resolveLocalSshKeyPath,
  resolveSshKeyDialogDefaultPath,
  SSH_KEY_FILE_MAX_BYTES,
  sshKeyFileErrorMessage,
} from './ssh-key-file'

function generateOpenSshEd25519(passphrase?: string): { private: string; public: string } {
  for (let attempt = 0; attempt < 16; attempt++) {
    const pair = passphrase
      ? sshUtils.generateKeyPairSync('ed25519', { passphrase, cipher: 'aes256-ctr', rounds: 4 })
      : sshUtils.generateKeyPairSync('ed25519')
    const parsed = sshUtils.parseKey(pair.private, passphrase)
    if (!(parsed instanceof Error) && !Array.isArray(parsed)) return pair
  }
  throw new Error('Failed to generate a valid OpenSSH ed25519 test key pair')
}

describe('SSH local key file header inspection and picker defaults', () => {
  let dir = ''

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kettu-ssh-keyfile-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('recognizes valid OpenSSH and PEM private keys and detects encryption without leaking key material', async () => {
    const plainOpenSsh = generateOpenSshEd25519()
    const encOpenSsh = generateOpenSshEd25519('top-secret-passphrase')
    const plainRsaPem = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey
    const encRsaPem = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: {
        type: 'pkcs1',
        format: 'pem',
        cipher: 'aes-256-cbc',
        passphrase: 'top-secret-passphrase',
      },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey
    const plainEcPem = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      privateKeyEncoding: { type: 'sec1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey

    const plainOpenSshFile = path.join(dir, 'id_ed25519')
    const encOpenSshFile = path.join(dir, 'id_ed25519_enc')
    const plainRsaFile = path.join(dir, 'legacy_rsa.pem')
    const encRsaFile = path.join(dir, 'legacy_rsa_enc.pem')
    const plainEcFile = path.join(dir, 'ec_key.key')

    await Promise.all([
      writeFile(plainOpenSshFile, plainOpenSsh.private, 'utf8'),
      writeFile(encOpenSshFile, encOpenSsh.private, 'utf8'),
      writeFile(plainRsaFile, plainRsaPem, 'utf8'),
      writeFile(encRsaFile, encRsaPem, 'utf8'),
      writeFile(plainEcFile, plainEcPem, 'utf8'),
    ])

    const r1 = await inspectLocalSshKeyFile(plainOpenSshFile)
    expect(r1).toEqual({
      status: 'valid',
      format: 'openssh',
      encrypted: false,
      algorithm: 'ssh-ed25519',
    })
    expect(JSON.stringify(r1)).not.toContain('BEGIN OPENSSH PRIVATE KEY')

    const r2 = await inspectLocalSshKeyFile(`"${encOpenSshFile}"`)
    expect(r2).toEqual({
      status: 'valid',
      format: 'openssh',
      encrypted: true,
      algorithm: 'ssh-ed25519',
    })
    expect(JSON.stringify(r2)).not.toContain('top-secret')

    expect(await inspectLocalSshKeyFile(plainRsaFile)).toEqual({
      status: 'valid',
      format: 'pem',
      encrypted: false,
      algorithm: 'ssh-rsa',
    })
    expect(await inspectLocalSshKeyFile(encRsaFile)).toEqual({
      status: 'valid',
      format: 'pem',
      encrypted: true,
      algorithm: 'ssh-rsa',
    })
    expect(await inspectLocalSshKeyFile(plainEcFile)).toEqual({
      status: 'valid',
      format: 'pem',
      encrypted: false,
      algorithm: 'ecdsa',
    })

    // Supports ~/ expansion against a custom home directory.
    await mkdir(path.join(dir, '.ssh'), { recursive: true })
    await writeFile(path.join(dir, '.ssh', 'id_ed25519'), plainOpenSsh.private, 'utf8')
    expect(await inspectLocalSshKeyFile('~/.ssh/id_ed25519', { home: dir })).toEqual({
      status: 'valid',
      format: 'openssh',
      encrypted: false,
      algorithm: 'ssh-ed25519',
    })
  })

  it('blocks PuTTY .ppk, public keys, PKCS#8, invalid text, binary, empty, directory, missing, and oversized files', async () => {
    const pair = generateOpenSshEd25519()
    const pkcs8Pem = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey

    const ppkV3File = path.join(dir, 'server.ppk')
    const ppkV2File = path.join(dir, 'legacy.ppk')
    const pubFile = path.join(dir, 'id_ed25519.pub')
    const rfcPubFile = path.join(dir, 'rfc4716.pub')
    const pkcs8File = path.join(dir, 'pkcs8.pem')
    const textFile = path.join(dir, 'notes.txt')
    const binaryFile = path.join(dir, 'random.bin')
    const emptyFile = path.join(dir, 'empty.key')
    const blankFile = path.join(dir, 'blank.key')
    const bigFile = path.join(dir, 'huge.key')
    const subDir = path.join(dir, 'folder')

    await Promise.all([
      writeFile(
        ppkV3File,
        'PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nComment: test\nPublic-Lines: 1\nAAAA\nPrivate-Lines: 1\nBBBB\nPrivate-MAC: 00\n',
      ),
      writeFile(
        ppkV2File,
        'PuTTY-User-Key-File-2: ssh-rsa\nEncryption: none\nComment: old\nPublic-Lines: 1\nAAAA\nPrivate-Lines: 1\nBBBB\nPrivate-MAC: 00\n',
      ),
      writeFile(pubFile, pair.public),
      writeFile(
        rfcPubFile,
        '---- BEGIN SSH2 PUBLIC KEY ----\nAAAAB3NzaC1yc2EAAAADAQAB\n---- END SSH2 PUBLIC KEY ----\n',
      ),
      writeFile(pkcs8File, pkcs8Pem),
      writeFile(textFile, 'not a private key at all\n'),
      writeFile(binaryFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])),
      writeFile(emptyFile, ''),
      writeFile(blankFile, '   \n\t\n'),
      writeFile(bigFile, Buffer.alloc(SSH_KEY_FILE_MAX_BYTES + 16, 0x41)),
      mkdir(subDir),
    ])

    expect(await inspectLocalSshKeyFile(ppkV3File)).toEqual({ status: 'unsupported_ppk' })
    expect(await inspectLocalSshKeyFile(ppkV2File)).toEqual({ status: 'unsupported_ppk' })
    expect(sshKeyFileErrorMessage({ status: 'unsupported_ppk' })).toMatch(/PuTTY.*\.ppk/i)

    expect(await inspectLocalSshKeyFile(pubFile)).toEqual({ status: 'public_key' })
    expect(await inspectLocalSshKeyFile(rfcPubFile)).toEqual({ status: 'public_key' })
    expect(
      inspectSshKeyHeader(
        Buffer.from('-----BEGIN PUBLIC KEY-----\nMIIBIjAN\n-----END PUBLIC KEY-----\n'),
      ),
    ).toEqual({ status: 'public_key' })

    expect(await inspectLocalSshKeyFile(pkcs8File)).toEqual({ status: 'unsupported_format' })
    expect(await inspectLocalSshKeyFile(textFile)).toEqual({ status: 'unsupported_format' })
    expect(await inspectLocalSshKeyFile(binaryFile)).toEqual({ status: 'unsupported_format' })
    expect(
      inspectSshKeyHeader(
        Buffer.from(
          '-----BEGIN OPENSSH PRIVATE KEY-----\nnot-valid-magic-body\n-----END OPENSSH PRIVATE KEY-----\n',
        ),
      ),
    ).toEqual({ status: 'unsupported_format' })

    expect(await inspectLocalSshKeyFile(emptyFile)).toEqual({ status: 'empty' })
    expect(await inspectLocalSshKeyFile(blankFile)).toEqual({ status: 'empty' })
    expect(await inspectLocalSshKeyFile(bigFile)).toEqual({ status: 'too_large' })
    expect(await inspectLocalSshKeyFile(subDir)).toEqual({ status: 'is_directory' })
    expect(await inspectLocalSshKeyFile(path.join(dir, 'does-not-exist'))).toEqual({
      status: 'not_found',
    })
    expect(await inspectLocalSshKeyFile('relative/id_ed25519')).toEqual({ status: 'invalid_path' })
    expect(await inspectLocalSshKeyFile('/tmp/bad\u0000key')).toEqual({ status: 'invalid_path' })
  })

  it('resolves cross-platform key paths and default dialog directory', async () => {
    expect(
      resolveLocalSshKeyPath('~/.ssh/id_rsa', { home: '/Users/dev', platform: 'darwin' }),
    ).toBe('/Users/dev/.ssh/id_rsa')
    expect(
      resolveLocalSshKeyPath('~\\.ssh\\id_rsa', { home: 'C:\\Users\\dev', platform: 'win32' }),
    ).toBe('C:\\Users\\dev\\.ssh\\id_rsa')
    expect(
      resolveLocalSshKeyPath('relative.key', { home: '/Users/dev', platform: 'linux' }),
    ).toBeNull()

    // Falls back to home when ~/.ssh does not exist.
    expect(await resolveSshKeyDialogDefaultPath(undefined, { home: dir })).toBe(dir)

    // Prefers ~/.ssh when it exists.
    const sshDir = path.join(dir, '.ssh')
    await mkdir(sshDir, { recursive: true })
    expect(await resolveSshKeyDialogDefaultPath(undefined, { home: dir })).toBe(sshDir)

    // Uses parent directory of an existing current path when provided.
    const customDir = path.join(dir, 'keys')
    await mkdir(customDir, { recursive: true })
    const customKey = path.join(customDir, 'deploy.pem')
    await writeFile(customKey, 'x')
    expect(await resolveSshKeyDialogDefaultPath(customKey, { home: dir })).toBe(customDir)
  })
})
