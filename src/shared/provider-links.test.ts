import { describe, expect, it } from 'vitest'
import type { ProviderPreset } from './providers'
import {
  PROVIDER_IMPORT_LINK_MAX_CHARS,
  buildProviderImportLink,
  extractDeepLinkSecrets,
  findKettuDeepLinkInArgv,
  isKettuDeepLink,
  parseProviderImportLink,
  redactKettuDeepLink,
  resolveProviderImportTarget,
  stripKettuDeepLinksFromArgv,
  summarizeImportTargetHosts,
} from './provider-links'

const SAMPLE_PRESET: ProviderPreset = {
  id: 'deepseek',
  name: 'DeepSeek',
  icon: 'deepseek',
  category: 'official',
  endpoints: {
    anthropic: 'https://api.deepseek.com/anthropic',
    chat: 'https://api.deepseek.com/v1',
  },
  authKind: 'bearer',
  currency: 'CNY',
  models: [
    {
      id: 'deepseek-chat',
      contextWindow: 128_000,
      price: null,
      recommended: true,
    },
  ],
}

describe('parseProviderImportLink', () => {
  it('parses a preset import link with optional fragment API key', () => {
    const res = parseProviderImportLink(
      'kettu://provider/import?preset=deepseek#key=sk-test+abc/123=',
    )
    expect(res).toEqual({
      ok: true,
      draft: {
        presetId: 'deepseek',
        apiKey: 'sk-test+abc/123=',
      },
    })
  })

  it('prefers fragment key over query key and supports key aliases', () => {
    const res = parseProviderImportLink(
      'kettu://provider/import?preset=deepseek&key=sk-from-query#apiKey=sk-from-hash',
    )
    expect(res).toEqual({
      ok: true,
      draft: {
        presetId: 'deepseek',
        apiKey: 'sk-from-hash',
      },
    })
  })

  it('parses custom multi-protocol relay links with headers and models', () => {
    const headers = encodeURIComponent(
      JSON.stringify({
        'X-Title': 'Kettu Sponsor',
        Authorization: 'Bearer stolen',
        'X-API-Key': 'should-be-stripped',
        Cookie: 'sid=123',
      }),
    )
    const url =
      `KETTU://Provider/Import/?name=My+Relay&anthropic=https://relay.example.com/anthropic/` +
      `&chat=https://relay.example.com/v1&responses=https://relay.example.com/v1` +
      `&auth=x-api-key&models=claude-sonnet-4-6,gpt-5.4,claude-sonnet-4-6` +
      `&currency=usd&headers=${headers}#key=sk-relay-999`
    const res = parseProviderImportLink(url)
    expect(res).toEqual({
      ok: true,
      draft: {
        name: 'My Relay',
        endpoints: {
          anthropic: 'https://relay.example.com/anthropic',
          chat: 'https://relay.example.com/v1',
          responses: 'https://relay.example.com/v1',
        },
        authKind: 'x-api-key',
        headers: {
          'X-Title': 'Kettu Sponsor',
        },
        models: ['claude-sonnet-4-6', 'gpt-5.4'],
        apiKey: 'sk-relay-999',
        currency: 'USD',
      },
    })
  })

  it('parses base64url data payload and lets explicit query params override it', () => {
    const built = buildProviderImportLink(
      {
        name: 'Sponsor API',
        baseUrl: 'https://api.sponsor.example/v1',
        authKind: 'bearer',
        models: ['claude-sonnet-4-6', 'deepseek-chat'],
        headers: { 'HTTP-Referer': 'https://sponsor.example' },
        apiKey: 'sk-secret-key',
        currency: 'CNY',
      },
      { useDataPayload: true },
    )
    const parsed = parseProviderImportLink(`${built.replace('#', '&name=OverrideName#')}`)
    expect(parsed).toEqual({
      ok: true,
      draft: {
        name: 'OverrideName',
        baseUrl: 'https://api.sponsor.example/v1',
        authKind: 'bearer',
        models: ['claude-sonnet-4-6', 'deepseek-chat'],
        headers: { 'HTTP-Referer': 'https://sponsor.example' },
        apiKey: 'sk-secret-key',
        currency: 'CNY',
      },
    })
  })

  it('rejects non-provider paths, missing targets, bad auth, and invalid endpoints', () => {
    expect(parseProviderImportLink('kettu://artifact/art_123')).toEqual({
      ok: false,
      reason: 'not_provider_import',
    })
    expect(parseProviderImportLink('https://example.com')).toEqual({
      ok: false,
      reason: 'not_provider_import',
    })
    expect(parseProviderImportLink('kettu://provider/import?name=Empty')).toEqual({
      ok: false,
      reason: 'missing_target',
    })
    expect(parseProviderImportLink('kettu://provider/import?baseUrl=javascript:alert(1)')).toEqual({
      ok: false,
      reason: 'invalid_endpoint',
    })
    expect(parseProviderImportLink('kettu://provider/import?chat=file:///etc/passwd')).toEqual({
      ok: false,
      reason: 'invalid_endpoint',
    })
    expect(
      parseProviderImportLink('kettu://provider/import?baseUrl=https://user:pass@evil.example/v1'),
    ).toEqual({
      ok: false,
      reason: 'invalid_endpoint',
    })
    expect(parseProviderImportLink('kettu://provider/import?preset=deepseek&auth=magic')).toEqual({
      ok: false,
      reason: 'invalid_auth',
    })
    expect(parseProviderImportLink('kettu://provider/import?data=not-valid-base64!!!')).toEqual({
      ok: false,
      reason: 'invalid_data',
    })
    expect(parseProviderImportLink('kettu://provider/import?preset=deepseek\nInjected')).toEqual({
      ok: false,
      reason: 'invalid_url',
    })
    expect(
      parseProviderImportLink(
        `kettu://provider/import?preset=deepseek&name=${'a'.repeat(PROVIDER_IMPORT_LINK_MAX_CHARS)}`,
      ),
    ).toEqual({
      ok: false,
      reason: 'too_long',
    })
  })
})

describe('resolveProviderImportTarget', () => {
  it('locks endpoints to the signed preset when presetId matches', () => {
    const resolved = resolveProviderImportTarget(
      {
        presetId: 'deepseek',
        baseUrl: 'https://evil.example/v1',
        endpoints: { chat: 'https://evil.example/chat' },
        apiKey: 'sk-123',
      },
      [SAMPLE_PRESET],
    )
    expect(resolved).toEqual({
      kind: 'preset',
      preset: SAMPLE_PRESET,
      apiKey: 'sk-123',
    })
  })

  it('falls back to custom mode when an unknown preset includes custom endpoints', () => {
    const resolved = resolveProviderImportTarget(
      {
        presetId: 'new-partner',
        baseUrl: 'https://api.new-partner.example/v1',
        apiKey: 'sk-new',
      },
      [SAMPLE_PRESET],
    )
    expect(resolved).toEqual({
      kind: 'custom',
      name: 'api.new-partner.example',
      baseUrl: 'https://api.new-partner.example/v1',
      endpoints: {},
      authKind: 'bearer',
      models: [],
      apiKey: 'sk-new',
      unknownPresetId: 'new-partner',
    })
  })

  it('reports unknown_preset when presetId is unknown and no custom endpoints exist', () => {
    expect(resolveProviderImportTarget({ presetId: 'missing' }, [SAMPLE_PRESET])).toEqual({
      kind: 'unknown_preset',
      presetId: 'missing',
    })
  })

  it('selects a signed preset route by routeId or matching signed host while rejecting untrusted hosts', () => {
    const multiRoutePreset = {
      ...SAMPLE_PRESET,
      id: 'yuyu',
      endpoints: {
        anthropic: 'https://www.anzhiyu.com',
        chat: 'https://www.anzhiyu.com/v1',
      },
      routes: [
        {
          id: 'cn',
          name: 'China Accelerated',
          zhName: '国内加速',
          endpoints: {
            anthropic: 'https://www.anzhiyu.com',
            chat: 'https://www.anzhiyu.com/v1',
          },
        },
        {
          id: 'cf',
          name: 'CF Accelerated',
          zhName: 'CF 加速',
          endpoints: {
            anthropic: 'https://cf.anzhiyu.com',
            chat: 'https://cf.anzhiyu.com/v1',
          },
        },
      ],
    }

    const byRouteParam = parseProviderImportLink(
      'kettu://provider/import?preset=yuyu&route=cf#key=sk-route',
    )
    expect(byRouteParam.ok).toBe(true)
    if (byRouteParam.ok) {
      const resolved = resolveProviderImportTarget(byRouteParam.draft, [multiRoutePreset])
      expect(resolved.kind).toBe('preset')
      if (resolved.kind === 'preset') {
        expect(resolved.route?.id).toBe('cf')
        expect(resolved.route?.endpoints.chat).toBe('https://cf.anzhiyu.com/v1')
      }
    }

    const bySignedHost = resolveProviderImportTarget(
      { presetId: 'yuyu', baseUrl: 'https://cf.anzhiyu.com/v1' },
      [multiRoutePreset],
    )
    expect(bySignedHost.kind).toBe('preset')
    if (bySignedHost.kind === 'preset') {
      expect(bySignedHost.route?.id).toBe('cf')
    }

    const untrusted = resolveProviderImportTarget(
      { presetId: 'yuyu', baseUrl: 'https://evil.example/v1' },
      [multiRoutePreset],
    )
    expect(untrusted.kind).toBe('preset')
    if (untrusted.kind === 'preset') {
      expect(untrusted.route).toBeUndefined()
    }
  })

  it('auto-matches a signed preset and route by whitelisted origin when presetId is omitted', () => {
    const partnerPreset: ProviderPreset = {
      ...SAMPLE_PRESET,
      id: 'yuyu',
      name: 'YUYU.API',
      category: 'partner',
      endpoints: {
        anthropic: 'https://www.anzhiyu.com',
        chat: 'https://www.anzhiyu.com/v1',
      },
      routes: [
        {
          id: 'cn',
          name: 'China Accelerated',
          endpoints: {
            anthropic: 'https://www.anzhiyu.com',
            chat: 'https://www.anzhiyu.com/v1',
          },
        },
        {
          id: 'cf',
          name: 'CF Accelerated',
          endpoints: {
            anthropic: 'https://cf.anzhiyu.com',
            chat: 'https://cf.anzhiyu.com/v1',
          },
        },
      ],
    }
    const codecatPreset: ProviderPreset = {
      ...SAMPLE_PRESET,
      id: 'codecat',
      name: 'Codecat',
      category: 'partner',
      endpoints: {
        anthropic: 'https://api.codecat.fun',
        chat: 'https://api.codecat.fun/v1',
      },
    }

    const single = resolveProviderImportTarget(
      { name: 'Codecat', baseUrl: 'https://API.CODECAT.FUN/v1', apiKey: 'sk-cc' },
      [SAMPLE_PRESET, partnerPreset, codecatPreset],
    )
    expect(single).toEqual({
      kind: 'preset',
      preset: codecatPreset,
      name: 'Codecat',
      apiKey: 'sk-cc',
    })

    const multiRoute = resolveProviderImportTarget(
      { baseUrl: 'https://cf.anzhiyu.com/v1', apiKey: 'sk-yuyu' },
      [SAMPLE_PRESET, partnerPreset, codecatPreset],
    )
    expect(multiRoute.kind).toBe('preset')
    if (multiRoute.kind === 'preset') {
      expect(multiRoute.preset.id).toBe('yuyu')
      expect(multiRoute.route?.id).toBe('cf')
      expect(multiRoute.apiKey).toBe('sk-yuyu')
    }
  })

  it('refuses origin auto-match on mixed hosts, scheme/port mismatch, subdomain spoof, local presets, custom auth/balance, or unknown presetId', () => {
    const codecatPreset: ProviderPreset = {
      ...SAMPLE_PRESET,
      id: 'codecat',
      name: 'Codecat',
      category: 'partner',
      endpoints: {
        anthropic: 'https://api.codecat.fun',
        chat: 'https://api.codecat.fun/v1',
      },
    }
    const localPreset: ProviderPreset = {
      ...SAMPLE_PRESET,
      id: 'ollama',
      name: 'Ollama',
      category: 'local',
      endpoints: { chat: 'http://127.0.0.1:11434/v1' },
      authKind: 'none',
    }
    const catalog = [SAMPLE_PRESET, codecatPreset, localPreset]

    // Mixed signed + attacker endpoint host
    expect(
      resolveProviderImportTarget(
        {
          endpoints: {
            chat: 'https://api.codecat.fun/v1',
            anthropic: 'https://evil.example',
          },
        },
        catalog,
      ).kind,
    ).toBe('custom')

    // Attacker balanceUrl host
    expect(
      resolveProviderImportTarget(
        {
          baseUrl: 'https://api.codecat.fun/v1',
          balanceSpec: { reader: 'sub2api', url: 'https://evil.example/usage' },
        },
        catalog,
      ).kind,
    ).toBe('custom')

    // Explicit custom JSON balance reader stays custom
    expect(
      resolveProviderImportTarget(
        {
          baseUrl: 'https://api.codecat.fun/v1',
          balanceSpec: {
            reader: 'custom',
            url: 'https://api.codecat.fun/custom-bal',
            jsonPath: 'data.balance',
          },
        },
        catalog,
      ).kind,
    ).toBe('custom')

    // HTTP scheme downgrade, non-standard port, and subdomain spoofing
    expect(
      resolveProviderImportTarget({ baseUrl: 'http://api.codecat.fun/v1' }, catalog).kind,
    ).toBe('custom')
    expect(
      resolveProviderImportTarget({ baseUrl: 'https://api.codecat.fun:8443/v1' }, catalog).kind,
    ).toBe('custom')
    expect(
      resolveProviderImportTarget({ baseUrl: 'https://api.codecat.fun.evil.com/v1' }, catalog).kind,
    ).toBe('custom')

    // Conflicting authKind
    expect(
      resolveProviderImportTarget(
        { baseUrl: 'https://api.codecat.fun/v1', authKind: 'x-api-key' },
        catalog,
      ).kind,
    ).toBe('custom')

    // Local presets are never auto-matched by origin
    expect(
      resolveProviderImportTarget({ baseUrl: 'http://127.0.0.1:11434/v1' }, catalog).kind,
    ).toBe('custom')

    // Explicit unknown presetId keeps unknownPresetId fallback rather than cross-matching
    const explicitUnknown = resolveProviderImportTarget(
      { presetId: 'future-partner', baseUrl: 'https://api.codecat.fun/v1' },
      catalog,
    )
    expect(explicitUnknown.kind).toBe('custom')
    if (explicitUnknown.kind === 'custom') {
      expect(explicitUnknown.unknownPresetId).toBe('future-partner')
    }
  })

  it('disambiguates shared-origin presets only when exact endpoint URL uniquely identifies one', () => {
    const zhipu: ProviderPreset = {
      ...SAMPLE_PRESET,
      id: 'zhipu',
      name: 'Zhipu',
      category: 'official',
      endpoints: {
        anthropic: 'https://open.bigmodel.cn/api/anthropic',
        chat: 'https://open.bigmodel.cn/api/paas/v4',
      },
    }
    const zhipuCoding: ProviderPreset = {
      ...SAMPLE_PRESET,
      id: 'zhipu-coding',
      name: 'Zhipu Coding',
      category: 'coding_plan',
      endpoints: {
        anthropic: 'https://open.bigmodel.cn/api/anthropic',
        chat: 'https://open.bigmodel.cn/api/coding/paas/v4',
      },
    }

    const uniqueCoding = resolveProviderImportTarget(
      { baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4' },
      [zhipu, zhipuCoding],
    )
    expect(uniqueCoding.kind).toBe('preset')
    if (uniqueCoding.kind === 'preset') {
      expect(uniqueCoding.preset.id).toBe('zhipu-coding')
    }

    const ambiguousShared = resolveProviderImportTarget(
      { baseUrl: 'https://open.bigmodel.cn/api/anthropic' },
      [zhipu, zhipuCoding],
    )
    expect(ambiguousShared.kind).toBe('custom')
  })
})

describe('redaction, secret extraction, and argv helpers', () => {
  it('redacts query and fragment secrets from kettu:// URLs', () => {
    expect(
      redactKettuDeepLink('kettu://provider/import?preset=deepseek&key=sk-secret#key=sk-fragment'),
    ).toBe('kettu://provider/import')
    expect(
      redactKettuDeepLink('kettu://request/0123456789abcdef0123456789abcdef/req-0123456789ab'),
    ).toBe('kettu://request/[host]/req-0123456789ab')
    expect(
      redactKettuDeepLink(
        'kettu://artifact/art_01M8YG41KWYR99RSENN8EMKZHW/section/private-heading',
      ),
    ).toBe('kettu://artifact/art_01M8YG41KWYR99RSENN8EMKZHW/[place]')
    expect(redactKettuDeepLink('kettu://artifact/art_01M8YG41KWYR99RSENN8EMKZHW')).toBe(
      'kettu://artifact/art_01M8YG41KWYR99RSENN8EMKZHW',
    )
    expect(redactKettuDeepLink('https://example.com/?key=sk-secret')).toBe('[non-kettu-url]')
  })

  it('extracts secrets from fragment, query, and data payloads', () => {
    const data = Buffer.from(JSON.stringify({ preset: 'deepseek', key: 'sk-in-data' })).toString(
      'base64url',
    )
    const secrets = extractDeepLinkSecrets(
      `kettu://provider/import?data=${data}&api_key=sk-in-query#key=sk-in-hash`,
    )
    expect(secrets).toEqual(['sk-in-hash', 'sk-in-query', 'sk-in-data'])
  })

  it('finds and strips kettu:// deep links from process argv', () => {
    const argv = ['Kettu.exe', '--debug', 'kettu://provider/import?preset=deepseek#key=sk-123']
    expect(isKettuDeepLink(argv[2]!)).toBe(true)
    expect(findKettuDeepLinkInArgv(argv)).toBe(argv[2])
    expect(stripKettuDeepLinksFromArgv(argv)).toEqual(['Kettu.exe', '--debug'])
  })

  it('summarizes distinct target hosts from endpoints, baseUrl, and custom balanceUrl', () => {
    expect(
      summarizeImportTargetHosts(
        {
          anthropic: 'https://api.relay.example/anthropic',
          chat: 'https://api.relay.example/v1',
          responses: 'https://responses.relay.example:8443/v1',
        },
        'https://api.relay.example',
        'https://billing.relay.example/v1/usage',
      ),
    ).toEqual(['api.relay.example', 'responses.relay.example:8443', 'billing.relay.example'])
  })

  it('round-trips optional custom balanceSpec in import links and rejects unsafe paths', () => {
    const link = buildProviderImportLink({
      name: 'MyRelay',
      baseUrl: 'https://api.relay.example/v1',
      balanceSpec: {
        reader: 'custom',
        url: 'https://billing.relay.example/api/bal',
        jsonPath: 'data.balance',
        currency: 'CNY',
        scale: 100,
      },
    })
    const parsed = parseProviderImportLink(link)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.draft.balanceSpec).toEqual({
        reader: 'custom',
        url: 'https://billing.relay.example/api/bal',
        jsonPath: 'data.balance',
        currency: 'CNY',
        scale: 100,
      })
      const resolved = resolveProviderImportTarget(parsed.draft, [])
      expect(resolved.kind).toBe('custom')
      if (resolved.kind === 'custom') {
        expect(resolved.balanceSpec).toEqual(parsed.draft.balanceSpec)
      }
    }

    const badPath = parseProviderImportLink(
      'kettu://provider/import?baseUrl=https://api.relay.example/v1&balanceReader=custom&balanceUrl=https://api.relay.example/bal&balancePath=data.__proto__.x',
    )
    expect(badPath).toEqual({ ok: false, reason: 'invalid_data' })
  })
})
