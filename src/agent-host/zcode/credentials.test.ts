// ZCode 凭据零解密探测、受管密钥隔离、代理环境映射与模型配置解析测试。

import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ZCODE_CREDENTIAL_KEYS,
  ZCODE_PERSONAL_PROVIDER_CONFIG_VAR,
  applyZCodeEnvCompat,
  ensureZCodeIsolatedSecret,
  fingerprintZCodeProviderConfig,
  inspectZCodeSignIn,
  isZCodeIsolatedDir,
  readZCodeModelCatalog,
  resolveZCodeConfigEnv,
  writeZCodeAccountCache,
  zcodeAccountCacheFile,
  zcodeCredentialsFile,
  zcodeManagedSecretFile,
  zcodeSourceMarkerFile,
} from './credentials'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-zcode-creds-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('ZCode 路径解析与环境变量兼容', () => {
  it('按 ZCODE_CREDENTIALS_FILE > ZCODE_DATA_BASE_DIR > home 优先级解析凭据路径', () => {
    expect(zcodeCredentialsFile({}, '/home/alice', 'linux')).toBe(
      '/home/alice/.zcode/v2/credentials.json',
    )
    expect(
      zcodeCredentialsFile({ ZCODE_DATA_BASE_DIR: '/data/zcode-work' }, '/home/alice', 'linux'),
    ).toBe('/data/zcode-work/.zcode/v2/credentials.json')
    expect(
      zcodeCredentialsFile(
        {
          ZCODE_DATA_BASE_DIR: '/data/zcode-work',
          ZCODE_CREDENTIALS_FILE: '/custom/creds.json',
        },
        '/home/alice',
        'linux',
      ),
    ).toBe('/custom/creds.json')
    expect(
      zcodeCredentialsFile(
        { ZCODE_DATA_BASE_DIR: 'C:\\Users\\Alice\\.kettu\\agents\\zcode-work' },
        'C:\\Users\\Alice',
        'win32',
      ),
    ).toBe('C:\\Users\\Alice\\.kettu\\agents\\zcode-work\\.zcode\\v2\\credentials.json')
  })

  it('准确区分默认主目录与独立隔离目录', () => {
    expect(isZCodeIsolatedDir({}, '/home/alice', 'darwin')).toBe(false)
    expect(
      isZCodeIsolatedDir({ ZCODE_DATA_BASE_DIR: '/home/alice' }, '/home/alice', 'darwin'),
    ).toBe(false)
    expect(
      isZCodeIsolatedDir(
        { ZCODE_DATA_BASE_DIR: '/home/alice/.kettu/agents/zcode~work' },
        '/home/alice',
        'darwin',
      ),
    ).toBe(true)
  })

  it('将标准代理与 CA 变量映射为 ZCODE_* 并在冲突时保留 ZCODE_CREDENTIAL_SECRET_FILE', () => {
    const compat = applyZCodeEnvCompat(
      {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: '.corp.local',
        NODE_EXTRA_CA_CERTS: '/etc/ssl/corp.pem',
        ZCODE_CREDENTIAL_SECRET: 'inline-secret-value-000000000000000000',
        ZCODE_CREDENTIAL_SECRET_FILE: '/secure/zcode-secret',
      },
      'darwin',
    )
    expect(compat.ZCODE_HTTP_PROXY).toBe('http://127.0.0.1:7890')
    expect(compat.ZCODE_NO_PROXY).toBe('.corp.local,localhost,127.0.0.1,::1')
    expect(compat.ZCODE_AGENT_CA_CERT).toBe('/etc/ssl/corp.pem')
    expect(compat.ZCODE_CREDENTIAL_SECRET).toBeUndefined()
    expect(compat.ZCODE_CREDENTIAL_SECRET_FILE).toBe('/secure/zcode-secret')
  })

  it('不覆盖已显式设置的 ZCODE_HTTP_PROXY 与 ZCODE_NO_PROXY', () => {
    const compat = applyZCodeEnvCompat(
      {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        ZCODE_HTTP_PROXY: 'http://127.0.0.1:9999',
        ZCODE_NO_PROXY: 'custom.local',
      },
      'linux',
    )
    expect(compat.ZCODE_HTTP_PROXY).toBe('http://127.0.0.1:9999')
    expect(compat.ZCODE_NO_PROXY).toBe('custom.local')
  })
})

describe('ZCode 多账号受管密钥排他初始化', () => {
  it('默认目录不创建 credential-secret，独立隔离目录创建 0600 高熵密钥且幂等', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const isolated = path.join(root, 'isolated')
    await mkdir(home, { recursive: true })
    await mkdir(isolated, { recursive: true })

    expect(
      await ensureZCodeIsolatedSecret({
        env: {},
        home,
        platform: process.platform as NodeJS.Platform,
      }),
    ).toBeNull()

    const secretPath = await ensureZCodeIsolatedSecret({
      env: { ZCODE_DATA_BASE_DIR: isolated },
      home,
      platform: process.platform as NodeJS.Platform,
    })
    expect(secretPath).toBe(path.join(isolated, '.zcode', 'v2', 'credential-secret'))
    const first = await readFile(secretPath!, 'utf8')
    expect(Buffer.byteLength(first, 'utf8')).toBeGreaterThanOrEqual(32)
    expect(Buffer.byteLength(first, 'utf8')).toBeLessThanOrEqual(4096)
    if (process.platform !== 'win32') {
      const info = await stat(secretPath!)
      expect(info.mode & 0o077).toBe(0)
    }

    // 重复调用不得覆盖已有密钥。
    const secondPath = await ensureZCodeIsolatedSecret({
      env: { ZCODE_DATA_BASE_DIR: isolated },
      home,
      platform: process.platform as NodeJS.Platform,
    })
    expect(secondPath).toBe(secretPath)
    expect(await readFile(secretPath!, 'utf8')).toBe(first)
  })

  it('隔离目录已绑定 OS 钥匙串（credential-source 或 enc:v2:os:）时绝不写入私有密钥文件', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const isolatedA = path.join(root, 'isolated-a')
    const isolatedB = path.join(root, 'isolated-b')
    const credsA = zcodeCredentialsFile({ ZCODE_DATA_BASE_DIR: isolatedA }, home, 'darwin')
    const credsB = zcodeCredentialsFile({ ZCODE_DATA_BASE_DIR: isolatedB }, home, 'darwin')
    await mkdir(path.dirname(credsA), { recursive: true })
    await mkdir(path.dirname(credsB), { recursive: true })
    await writeFile(zcodeSourceMarkerFile(credsA, 'darwin'), 'os\n', 'utf8')
    await writeFile(
      credsB,
      JSON.stringify({ [ZCODE_CREDENTIAL_KEYS.zaiAccessToken]: 'enc:v2:os:abc:1.2.3' }),
      'utf8',
    )

    expect(
      await ensureZCodeIsolatedSecret({
        env: { ZCODE_DATA_BASE_DIR: isolatedA },
        home,
        platform: 'darwin',
      }),
    ).toBeNull()
    expect(
      await ensureZCodeIsolatedSecret({
        env: { ZCODE_DATA_BASE_DIR: isolatedB },
        home,
        platform: 'darwin',
      }),
    ).toBeNull()
    expect(await stat(zcodeManagedSecretFile(credsA, 'darwin')).catch(() => null)).toBeNull()
    expect(await stat(zcodeManagedSecretFile(credsB, 'darwin')).catch(() => null)).toBeNull()
  })
})

describe('ZCode 零解密登录态探测与修订号缓存失效', () => {
  it('区分未登录、Z.AI、BigModel、桌面中国区 zai_cn 与个人 API Key，并在外部切号时作废旧邮箱', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const kettuDir = path.join(root, 'kettu-ext')
    const credsFile = zcodeCredentialsFile({}, home, 'darwin')
    const cacheFile = zcodeAccountCacheFile(kettuDir, credsFile, 'darwin')
    await mkdir(path.dirname(credsFile), { recursive: true })

    // 1. 初始未登录。
    const empty = await inspectZCodeSignIn({ env: {}, home, platform: 'darwin', cacheFile })
    expect(empty.signedIn).toBe(false)
    expect(empty.account).toBeNull()

    // 2. Z.AI OAuth 登录 + 匹配修订摘要的缓存。
    await writeFile(
      credsFile,
      JSON.stringify({
        [ZCODE_CREDENTIAL_KEYS.activeProvider]: 'enc:v2:os:000000000000000000000001:iv.tag.ct',
        [ZCODE_CREDENTIAL_KEYS.zaiAccessToken]: 'enc:v2:os:000000000000000000000001:iv.tag.ct',
        [ZCODE_CREDENTIAL_KEYS.sessionRevision]: 'enc:v2:os:000000000000000000000001:rev1.tag.ct',
      }),
      'utf8',
    )
    const firstRead = await inspectZCodeSignIn({ env: {}, home, platform: 'darwin', cacheFile })
    expect(firstRead.signedIn).toBe(true)
    expect(firstRead.provider).toBe('zai')
    expect(firstRead.encryptionSource).toBe('os')
    expect(firstRead.sessionRevisionHash).toBeTruthy()

    await writeZCodeAccountCache(cacheFile, {
      version: 1,
      provider: 'zai',
      email: 'alice@example.com',
      name: 'Alice',
      userId: 'u_1',
      model: 'GLM-5.4',
      sessionRevisionHash: firstRead.sessionRevisionHash,
      updatedAt: Date.now(),
    })

    const withCache = await inspectZCodeSignIn({ env: {}, home, platform: 'darwin', cacheFile })
    expect(withCache.account).toEqual({
      kind: 'account',
      label: 'Z.AI Coding Plan',
      email: 'alice@example.com',
    })

    // 3. 外部终端/桌面端切号后，session_revision 密文变化，旧邮箱缓存必须自动失效。
    await writeFile(
      credsFile,
      JSON.stringify({
        [ZCODE_CREDENTIAL_KEYS.bigmodelAccessToken]:
          'enc:v2:env:000000000000000000000002:iv.tag.ct',
        [ZCODE_CREDENTIAL_KEYS.sessionRevision]: 'enc:v2:env:000000000000000000000002:rev2.tag.ct',
      }),
      'utf8',
    )
    const switched = await inspectZCodeSignIn({ env: {}, home, platform: 'darwin', cacheFile })
    expect(switched.provider).toBe('bigmodel')
    expect(switched.encryptionSource).toBe('env')
    expect(switched.account).toEqual({
      kind: 'account',
      label: 'BigModel Coding Plan',
      email: null,
    })

    // 4. 识别 ZCode 桌面端中国区会话（oauth:zai_cn:access_token）。
    await writeFile(
      credsFile,
      JSON.stringify({
        [ZCODE_CREDENTIAL_KEYS.zaiCnAccessToken]: 'enc:v2:os:000000000000000000000001:iv.tag.ct',
        [ZCODE_CREDENTIAL_KEYS.linkedBigModel]: 'enc:v2:os:000000000000000000000001:iv.tag.ct',
      }),
      'utf8',
    )
    const chinaDesktop = await inspectZCodeSignIn({ env: {}, home, platform: 'darwin', cacheFile })
    expect(chinaDesktop.signedIn).toBe(true)
    expect(chinaDesktop.provider).toBe('zai_cn')
    expect(chinaDesktop.hasDesktopChinaSession).toBe(true)
    expect(chinaDesktop.account).toEqual({
      kind: 'account',
      label: 'ZCode (CN)',
      email: null,
    })

    // 5. 凭据库清空但个人 provider_config.json 配有自定义 API Key 时，识别为 api_key。
    await writeFile(credsFile, '{}', 'utf8')
    await chmod(credsFile, 0o600).catch(() => {})
    const providerFile = path.join(path.dirname(credsFile), 'provider_config.json')
    await writeFile(
      providerFile,
      JSON.stringify({
        schemaVersion: 1,
        config: {
          providerConfigRules: {
            providerRules: [
              {
                providerId: 'custom-openai',
                providerName: 'My Gateway',
                config: {
                  access: { type: 'api-key', apiKey: 'sk-test' },
                  personalModelIds: ['glm-5.4-custom'],
                },
              },
            ],
          },
          defaultModelSelection: { providerId: 'custom-openai', modelId: 'glm-5.4-custom' },
        },
      }),
      'utf8',
    )
    const personal = await inspectZCodeSignIn({ env: {}, home, platform: 'darwin', cacheFile })
    expect(personal.signedIn).toBe(true)
    expect(personal.provider).toBe('personal')
    expect(personal.account).toEqual({
      kind: 'api_key',
      label: 'My Gateway',
      email: null,
    })

    const catalog = await readZCodeModelCatalog({ env: {}, home, platform: 'darwin' })
    expect(catalog.defaultModelId).toBe('glm-5.4-custom')
    expect(catalog.models.map((m) => m.id)).toContain('glm-5.4-custom')
    expect(catalog.models.map((m) => m.id)).toContain('GLM-5.4')
  })

  it('fingerprints provider_config.json changes and isolates specEnv personal config for added instances', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const isolated = path.join(root, 'isolated')
    await mkdir(home, { recursive: true })
    await mkdir(isolated, { recursive: true })

    const missing = await fingerprintZCodeProviderConfig({ env: {}, home, platform: 'darwin' })
    expect(missing.exists).toBe(false)
    expect(missing.fingerprint).toMatch(/^zcode:missing:/)

    await mkdir(path.dirname(missing.file), { recursive: true })
    await writeFile(missing.file, '{"schemaVersion":1,"config":{}}', 'utf8')
    const initial = await fingerprintZCodeProviderConfig({ env: {}, home, platform: 'darwin' })
    expect(initial.exists).toBe(true)
    expect(initial.fingerprint).not.toBe(missing.fingerprint)

    await writeFile(
      missing.file,
      JSON.stringify({
        schemaVersion: 1,
        config: { defaultModelSelection: { providerId: 'magpie', modelId: 'group/glm-5.4' } },
      }),
      'utf8',
    )
    const updated = await fingerprintZCodeProviderConfig({ env: {}, home, platform: 'darwin' })
    expect(updated.exists).toBe(true)
    expect(updated.fingerprint).not.toBe(initial.fingerprint)

    const specEnv = {
      [ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]: missing.file,
    }
    const defaultEnv = resolveZCodeConfigEnv({
      env: { HOME: home },
      specEnv,
      home,
      platform: 'darwin',
    })
    expect(defaultEnv[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]).toBe(missing.file)

    const isolatedEnv = resolveZCodeConfigEnv({
      env: { HOME: home, ZCODE_DATA_BASE_DIR: isolated },
      specEnv,
      home,
      platform: 'darwin',
    })
    expect(isolatedEnv[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]).toBe(
      path.join(isolated, '.zcode', 'v2', 'provider_config.json'),
    )
  })
})
