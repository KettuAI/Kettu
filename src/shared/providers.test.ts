import { describe, expect, it } from 'vitest'
import {
  PRESET_ICON_SVG_MAX_LENGTH,
  defaultProviderModelId,
  isLocalEndpoints,
  isLoopbackHost,
  isLoopbackUrl,
  isModelMissingUpstream,
  maskKeyLast4,
  modelProtocols,
  normalizeProtocolEndpointUrl,
  normalizeProviderEndpoints,
  offeredProviderModels,
  presetBaseAddress,
  presetIconSvgDataUrl,
  providerModelsCleared,
  providerProtocols,
  rewritePresetEndpointsBaseUrl,
  sanitizePresetIconSvg,
  sharedEndpointsBaseAddress,
  withProviderModels,
  type ProviderModel,
  type ProviderModelSelection,
} from './providers'

describe('provider shared helpers', () => {
  it('identifies loopback hosts and URLs as local gateways', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost('127.0.1.5')).toBe(true)
    expect(isLoopbackHost('localhost')).toBe(true)
    expect(isLoopbackHost('sub.localhost')).toBe(true)
    expect(isLoopbackHost('::1')).toBe(true)
    expect(isLoopbackHost('[::1]')).toBe(true)
    expect(isLoopbackHost('api.deepseek.com')).toBe(false)
    expect(isLoopbackHost('192.168.1.10')).toBe(false)

    expect(isLoopbackUrl('http://127.0.0.1:4000/v1')).toBe(true)
    expect(isLoopbackUrl('http://localhost:3425')).toBe(true)
    expect(isLoopbackUrl('http://[::1]:8080/v1')).toBe(true)
    expect(isLoopbackUrl('https://api.deepseek.com/v1')).toBe(false)
    expect(isLoopbackUrl('ftp://127.0.0.1/v1')).toBe(false)
    expect(isLoopbackUrl('not-a-url')).toBe(false)

    expect(
      isLocalEndpoints({
        anthropic: 'http://127.0.0.1:4000',
        chat: 'http://localhost:4000/v1',
      }),
    ).toBe(true)
    expect(
      isLocalEndpoints({
        anthropic: 'http://127.0.0.1:4000',
        chat: 'https://api.example.com/v1',
      }),
    ).toBe(false)
    expect(isLocalEndpoints({})).toBe(false)
  })

  it('derives provider and model protocols from configured endpoints', () => {
    const provider = {
      endpoints: {
        anthropic: 'https://api.deepseek.com/anthropic',
        chat: 'https://api.deepseek.com/v1',
      },
    }
    expect(providerProtocols(provider)).toEqual(['anthropic', 'chat'])
    expect(modelProtocols(provider, {})).toEqual(['anthropic', 'chat'])
    expect(modelProtocols(provider, { protocols: ['chat', 'responses'] })).toEqual(['chat'])
  })

  it('masks key last 4 characters only for secrets long enough to avoid leakage', () => {
    expect(maskKeyLast4(null)).toBeNull()
    expect(maskKeyLast4('')).toBeNull()
    expect(maskKeyLast4('short')).toBeNull()
    expect(maskKeyLast4('1234567')).toBeNull()
    expect(maskKeyLast4('sk-12345678907f3a')).toBe('7f3a')
  })

  it('extracts and rewrites local preset base addresses across protocol endpoints', () => {
    const magpie = {
      anthropic: 'http://127.0.0.1:3425',
      chat: 'http://127.0.0.1:3425/v1',
    }
    const cliProxy = {
      anthropic: 'http://127.0.0.1:8317',
      chat: 'http://127.0.0.1:8317/v1',
      responses: 'http://127.0.0.1:8317/v1',
    }
    const vllm = {
      chat: 'http://127.0.0.1:8000/v1',
      responses: 'http://127.0.0.1:8000/v1',
    }

    expect(presetBaseAddress(magpie)).toBe('http://127.0.0.1:3425')
    expect(presetBaseAddress(vllm)).toBe('http://127.0.0.1:8000')

    expect(rewritePresetEndpointsBaseUrl(magpie, 'http://127.0.0.1:4425')).toEqual({
      anthropic: 'http://127.0.0.1:4425',
      chat: 'http://127.0.0.1:4425/v1',
    })
    expect(rewritePresetEndpointsBaseUrl(cliProxy, 'http://localhost:9000')).toEqual({
      anthropic: 'http://localhost:9000',
      chat: 'http://localhost:9000/v1',
      responses: 'http://localhost:9000/v1',
    })
    expect(rewritePresetEndpointsBaseUrl(vllm, 'http://192.168.1.50:8080')).toEqual({
      chat: 'http://192.168.1.50:8080/v1',
      responses: 'http://192.168.1.50:8080/v1',
    })
    expect(rewritePresetEndpointsBaseUrl(magpie, 'http://127.0.0.1:4425/v1/')).toEqual({
      anthropic: 'http://127.0.0.1:4425',
      chat: 'http://127.0.0.1:4425/v1',
    })
    expect(
      rewritePresetEndpointsBaseUrl(magpie, 'http://127.0.0.1:4425/v1/chat/completions'),
    ).toEqual({
      anthropic: 'http://127.0.0.1:4425',
      chat: 'http://127.0.0.1:4425/v1',
    })
    expect(rewritePresetEndpointsBaseUrl(magpie, 'https://proxy.example.com/llm')).toEqual({
      anthropic: 'https://proxy.example.com/llm',
      chat: 'https://proxy.example.com/llm/v1',
    })
    expect(rewritePresetEndpointsBaseUrl(magpie, '   ')).toEqual({
      anthropic: '',
      chat: '',
    })

    const deepseek = {
      anthropic: 'https://api.deepseek.com/anthropic',
      chat: 'https://api.deepseek.com/v1',
    }
    expect(sharedEndpointsBaseAddress(magpie)).toBe('http://127.0.0.1:3425')
    expect(sharedEndpointsBaseAddress(vllm)).toBe('http://127.0.0.1:8000')
    expect(sharedEndpointsBaseAddress(deepseek)).toBe('https://api.deepseek.com')
    expect(
      sharedEndpointsBaseAddress({
        anthropic: 'https://proxy.example.com/llm',
        chat: 'https://proxy.example.com/llm/v1',
      }),
    ).toBe('https://proxy.example.com/llm')
    expect(
      sharedEndpointsBaseAddress({
        anthropic: 'https://api.anthropic.com',
        chat: 'https://api.openai.com/v1',
      }),
    ).toBeNull()
    expect(rewritePresetEndpointsBaseUrl(deepseek, 'http://127.0.0.1:8080')).toEqual({
      anthropic: 'http://127.0.0.1:8080/anthropic',
      chat: 'http://127.0.0.1:8080/v1',
    })
    expect(rewritePresetEndpointsBaseUrl(deepseek, 'http://127.0.0.1:8080/v1')).toEqual({
      anthropic: 'http://127.0.0.1:8080/anthropic',
      chat: 'http://127.0.0.1:8080/v1',
    })
  })

  it('accepts static self-contained preset icon SVGs and rejects scripts, events, and external URLs', () => {
    const valid =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g"><stop offset="0" stop-color="#9731d0"/></linearGradient></defs><rect width="64" height="64" fill="url(#g)"/></svg>'
    expect(sanitizePresetIconSvg(`  ${valid}  `)).toBe(valid)
    expect(presetIconSvgDataUrl(valid)).toMatch(/^data:image\/svg\+xml;charset=utf-8,/)

    expect(sanitizePresetIconSvg('<svg><script>alert(1)</script></svg>')).toBeNull()
    expect(sanitizePresetIconSvg('<svg onload="alert(1)"><rect/></svg>')).toBeNull()
    expect(sanitizePresetIconSvg('<svg><foreignObject><div/></foreignObject></svg>')).toBeNull()
    expect(sanitizePresetIconSvg('<svg><image href="https://evil.test/x.png"/></svg>')).toBeNull()
    expect(sanitizePresetIconSvg('<svg><rect fill="url(https://evil.test/g)"/></svg>')).toBeNull()
    expect(sanitizePresetIconSvg('<svg><style>*{fill:red}</style></svg>')).toBeNull()
    expect(sanitizePresetIconSvg('<svg></svg><svg></svg>')).toBeNull()
    expect(sanitizePresetIconSvg(`<svg>${'a'.repeat(PRESET_ICON_SVG_MAX_LENGTH)}</svg>`)).toBeNull()
    expect(presetIconSvgDataUrl('<svg onload="x"></svg>')).toBeNull()
  })

  it('normalizes per-protocol endpoint URLs by stripping pasted trailing operation paths', () => {
    expect(normalizeProtocolEndpointUrl('https://example.com/v1/responses', 'responses')).toBe(
      'https://example.com/v1',
    )
    expect(normalizeProtocolEndpointUrl('https://example.com/responses/', 'responses')).toBe(
      'https://example.com',
    )
    expect(
      normalizeProtocolEndpointUrl(
        'https://example.com/proxy/v1/responses?api-version=2025-01-01',
        'responses',
      ),
    ).toBe('https://example.com/proxy/v1?api-version=2025-01-01')

    expect(normalizeProtocolEndpointUrl('https://example.com/v1/chat/completions', 'chat')).toBe(
      'https://example.com/v1',
    )
    expect(
      normalizeProtocolEndpointUrl('https://example.com/v3/openai/chat/completions/', 'chat'),
    ).toBe('https://example.com/v3/openai')
    expect(normalizeProtocolEndpointUrl('https://example.com/chat/completions', 'chat')).toBe(
      'https://example.com',
    )
    expect(normalizeProtocolEndpointUrl('https://example.com/v1/models', 'chat')).toBe(
      'https://example.com/v1',
    )
    expect(normalizeProtocolEndpointUrl('https://example.com/custom-chat', 'chat')).toBe(
      'https://example.com/custom-chat',
    )

    expect(normalizeProtocolEndpointUrl('https://api.anthropic.com/v1/messages', 'anthropic')).toBe(
      'https://api.anthropic.com',
    )
    expect(
      normalizeProtocolEndpointUrl('https://api.deepseek.com/anthropic/v1/messages/', 'anthropic'),
    ).toBe('https://api.deepseek.com/anthropic')
    expect(
      normalizeProtocolEndpointUrl('https://api.deepseek.com/anthropic/messages', 'anthropic'),
    ).toBe('https://api.deepseek.com/anthropic')
    expect(normalizeProtocolEndpointUrl('https://api.anthropic.com/v1/models', 'anthropic')).toBe(
      'https://api.anthropic.com',
    )
    expect(normalizeProtocolEndpointUrl('https://api.siliconflow.cn/v1', 'anthropic')).toBe(
      'https://api.siliconflow.cn/v1',
    )

    expect(
      normalizeProtocolEndpointUrl(
        'https://generativelanguage.googleapis.com/v1beta/models',
        'gemini',
      ),
    ).toBe('https://generativelanguage.googleapis.com/v1beta')
    expect(
      normalizeProtocolEndpointUrl(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
        'gemini',
      ),
    ).toBe('https://generativelanguage.googleapis.com/v1beta')
    expect(
      normalizeProtocolEndpointUrl(
        'https://generativelanguage.googleapis.com/v1/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
        'gemini',
      ),
    ).toBe('https://generativelanguage.googleapis.com/v1?alt=sse')

    expect(
      normalizeProviderEndpoints({
        anthropic: 'https://gw.example.com/v1/messages',
        chat: 'https://gw.example.com/v1/chat/completions',
        responses: 'https://gw.example.com/v1/responses',
        gemini: 'https://gw.example.com/v1beta/models',
      }),
    ).toEqual({
      anthropic: 'https://gw.example.com',
      chat: 'https://gw.example.com/v1',
      responses: 'https://gw.example.com/v1',
      gemini: 'https://gw.example.com/v1beta',
    })

    expect(normalizeProtocolEndpointUrl('not-a-url', 'chat')).toBe('not-a-url')
    expect(normalizeProtocolEndpointUrl('ftp://example.com/v1/responses', 'responses')).toBe(
      'ftp://example.com/v1/responses',
    )
  })

  it('offers no model once the user unticks them all, and every model before a pick (#6990)', () => {
    const model = (id: string, extra: Partial<ProviderModel> = {}): ProviderModel => ({
      id,
      contextWindow: null,
      price: null,
      enabled: false,
      source: 'preset',
      ...extra,
    })
    const ids = (provider: ProviderModelSelection) =>
      offeredProviderModels(provider).map((m) => m.id)

    const untouched: ProviderModelSelection = {
      models: [model('a'), model('b'), model('gone', { missingUpstream: true })],
    }
    expect(ids(untouched)).toEqual(['a', 'b'])
    expect(providerModelsCleared(untouched)).toBe(false)
    expect(defaultProviderModelId(untouched)).toBe('a')

    const ticked: ProviderModelSelection = {
      models: [model('a', { enabled: true }), model('b')],
    }
    const cleared = withProviderModels(ticked, [model('a'), model('b')])
    expect(cleared.modelsPicked).toBe(true)
    expect(ids(cleared)).toEqual([])
    expect(providerModelsCleared(cleared)).toBe(true)
    expect(defaultProviderModelId(cleared)).toBe('')

    const some = withProviderModels(cleared, [model('a'), model('b', { enabled: true })])
    expect(ids(some)).toEqual(['b'])
    expect(providerModelsCleared(some)).toBe(false)
    expect(defaultProviderModelId(some)).toBe('b')

    // A renamed, added or removed model is no pick, so a new provider keeps showing its models.
    const edited = withProviderModels(untouched, [model('a', { name: 'A' }), model('c')])
    expect(edited.modelsPicked).toBeUndefined()
    expect(ids(edited)).toEqual(['a', 'c'])

    // A provider without a catalog has nothing to untick.
    expect(providerModelsCleared({ models: [], modelsPicked: true })).toBe(false)

    // Manually added custom models remain offered even if an older host sent missingUpstream.
    const customOnly: ProviderModelSelection = {
      modelsPicked: true,
      models: [
        model('cn:deepseek-v4.1-flash', {
          source: 'custom',
          enabled: true,
          missingUpstream: true,
        }),
        model('gone-synced', { source: 'synced', enabled: true, missingUpstream: true }),
      ],
    }
    expect(isModelMissingUpstream(customOnly.models[0]!)).toBe(false)
    expect(isModelMissingUpstream(customOnly.models[1]!)).toBe(true)
    expect(ids(customOnly)).toEqual(['cn:deepseek-v4.1-flash'])
    expect(defaultProviderModelId(customOnly)).toBe('cn:deepseek-v4.1-flash')
  })
})
