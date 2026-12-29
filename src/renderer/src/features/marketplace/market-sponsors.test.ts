import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { openExternalUrlMock, useTranslationMock } = vi.hoisted(() => ({
  openExternalUrlMock: vi.fn(),
  useTranslationMock: vi.fn(() => ({ i18n: { language: 'zh-CN' } })),
}))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>()
  return {
    ...actual,
    useTranslation: useTranslationMock,
  }
})

vi.mock('@renderer/components/affect/app-shell', () => ({
  Icon: () => null,
}))

vi.mock('@renderer/features/settings/providers/helpers', () => ({
  PARTNER_APPLY_URL: 'https://kettu.sh/partners',
  openExternalUrl: openExternalUrlMock,
}))

import { MARKET_LCAYUN_URL, MARKET_MODELGO_URL, MarketSponsors } from './market-sponsors'

function collectButtons(node: ReactNode, out: ReactElement<Record<string, unknown>>[] = []) {
  if (!node) return out
  if (Array.isArray(node)) {
    for (const child of node) collectButtons(child, out)
    return out
  }
  if (isValidElement<Record<string, unknown>>(node)) {
    if (node.type === 'button') out.push(node)
    collectButtons(node.props.children as ReactNode, out)
  }
  return out
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children)
  return ''
}

describe('MarketSponsors', () => {
  beforeEach(() => {
    openExternalUrlMock.mockReset()
    useTranslationMock.mockReturnValue({ i18n: { language: 'zh-CN' } })
  })

  it('preserves required UTM and referral parameters on ModelGo and Lcayun URLs', () => {
    const modelgo = new URL(MARKET_MODELGO_URL)
    expect(modelgo.origin + modelgo.pathname).toBe('https://modelgo.ai/zh')
    expect(modelgo.searchParams.get('utm_source')).toBe('kettu')
    expect(modelgo.searchParams.get('utm_medium')).toBe('sponsorship')
    expect(modelgo.searchParams.get('utm_campaign')).toBe('app')
    expect(modelgo.searchParams.get('utm_adgroup')).toBe('market')
    expect(modelgo.searchParams.get('aff')).toBe('U3ECPBGB')

    const lcayun = new URL(MARKET_LCAYUN_URL)
    expect(lcayun.origin + lcayun.pathname).toBe('https://www.lcayun.com/')
    expect(lcayun.searchParams.get('utm_source')).toBe('kettu')
    expect(lcayun.searchParams.get('utm_medium')).toBe('referral')
    expect(lcayun.searchParams.get('utm_campaign')).toBe('multiregion_cloud')
    expect(lcayun.searchParams.get('utm_content')).toBe('marketplace')
  })

  it('renders ModelGo banner, Lcayun #1 card, and two partner placeholder slots in zh-CN', () => {
    const tree = MarketSponsors()
    const text = textOf(tree)
    expect(text).toContain('GPT')
    expect(text).toContain('Claude')
    expect(text).toContain('Gemini')
    expect(text).toContain('DeepSeek')
    expect(text).toContain('DeepSeek V4.1 Flash 1214')
    expect(text).toContain('5 折')
    expect(text).toContain('$25')
    expect(text).toContain('莱卡云 · 云服务器')
    expect(text).toContain('就近部署')
    expect(text).toContain('查看配置')

    const buttons = collectButtons(tree)
    // Banner + "成为合作伙伴" link + Lcayun #1 + 2 placeholders
    expect(buttons).toHaveLength(5)
    ;(buttons[0]!.props.onClick as () => void)()
    ;(buttons[2]!.props.onClick as () => void)()
    ;(buttons[3]!.props.onClick as () => void)()
    ;(buttons[4]!.props.onClick as () => void)()

    expect(openExternalUrlMock).toHaveBeenNthCalledWith(1, MARKET_MODELGO_URL)
    expect(openExternalUrlMock).toHaveBeenNthCalledWith(2, MARKET_LCAYUN_URL)
    expect(openExternalUrlMock).toHaveBeenNthCalledWith(3, 'https://kettu.sh/partners')
    expect(openExternalUrlMock).toHaveBeenNthCalledWith(4, 'https://kettu.sh/partners')
  })

  it('renders localized English copy when language is en', () => {
    useTranslationMock.mockReturnValue({ i18n: { language: 'en' } })
    const text = textOf(MarketSponsors())
    expect(text).toContain('One API for')
    expect(text).toContain('50% off')
    expect(text).toContain('LCAYUN · Cloud Servers')
    expect(text).toContain('Deploy Nearby')
    expect(text).toContain('View plans')
    expect(text).toContain('Open slot')
  })
})
