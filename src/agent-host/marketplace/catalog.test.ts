import { describe, expect, it } from 'vitest'
import { catalogSections, LISTINGS, SECTIONS } from './catalog'

const KLING_GLOBAL_ID = 'io.github.klingai-dev/kling-ai'
const KLING_CN_ID = 'io.github.klingai-dev/kling-ai-cn'

function registryEntry(name: string, title: string, url: string) {
  return {
    server: {
      name,
      title,
      description: `Official ${title} MCP server.`,
      version: '1.0.2',
      websiteUrl: `${new URL(url).origin}/app/mcp/guide`,
      remotes: [{ type: 'streamable-http', url }],
    },
    _meta: {
      'io.modelcontextprotocol.registry/official': {
        status: 'active',
        updatedAt: '2026-11-22T10:07:44.526923Z',
      },
    },
  }
}

describe('Marketplace curated catalog', () => {
  it('registers official Kling AI Global and China entries in LISTINGS and SECTIONS', () => {
    expect(LISTINGS[KLING_GLOBAL_ID]).toEqual({
      official: true,
      brand: 'kling',
      title: 'Kling AI',
    })
    expect(LISTINGS[KLING_CN_ID]).toEqual({
      official: true,
      brand: 'kling',
      title: 'Kling AI (China)',
    })

    const featured = SECTIONS.find((section) => section.id === 'featured')
    const design = SECTIONS.find((section) => section.id === 'design')
    expect(featured?.ids).toContain(KLING_GLOBAL_ID)
    expect(design?.ids).toContain(KLING_GLOBAL_ID)
    expect(design?.ids).toContain(KLING_CN_ID)
  })

  it('parses Kling AI Global and China registry entries as browser OAuth Streamable HTTP servers', () => {
    const sections = catalogSections({
      [KLING_GLOBAL_ID]: registryEntry(
        KLING_GLOBAL_ID,
        'Kling AI Global Plugin',
        'https://kling.ai/mcp/plugin',
      ),
      [KLING_CN_ID]: registryEntry(
        KLING_CN_ID,
        '可灵 AI 中国区 · Kling AI China Plugin',
        'https://klingai.com/mcp/plugin',
      ),
    })

    const design = sections.find((section) => section.id === 'design')
    expect(design?.items).toEqual([
      expect.objectContaining({
        id: KLING_GLOBAL_ID,
        title: 'Kling AI Global Plugin',
        publisher: 'klingai-dev',
        official: true,
        brand: 'kling',
        spec: {
          type: 'http',
          transport: 'streamable-http',
          url: 'https://kling.ai/mcp/plugin',
          headers: [],
          oauth: { flow: 'browser' },
        },
      }),
      expect.objectContaining({
        id: KLING_CN_ID,
        title: '可灵 AI 中国区 · Kling AI China Plugin',
        publisher: 'klingai-dev',
        official: true,
        brand: 'kling',
        spec: {
          type: 'http',
          transport: 'streamable-http',
          url: 'https://klingai.com/mcp/plugin',
          headers: [],
          oauth: { flow: 'browser' },
        },
      }),
    ])
  })
})
