import { describe, expect, it } from 'vitest'
import { communityDescription, communityName, type CommunityItem } from './market-community'

function makeItem(overrides: Partial<CommunityItem> = {}): CommunityItem {
  return {
    id: 'abc2345672',
    handle: 'kettu-labs',
    slug: 'test-first-feature',
    name: 'Test-first feature',
    kind: 'workflow',
    description: 'Write the spec and failing tests before implementing.',
    visibility: 'public',
    official: true,
    version: '1.0.0',
    installs: 120,
    updatedAt: '2026-12-08T00:00:00Z',
    ...overrides,
  }
}

describe('communityName & communityDescription (#4539)', () => {
  it('优先匹配精确 locale，随后按语言前缀与默认英文逐级回退', () => {
    const item = makeItem({
      locales: {
        'zh-CN': {
          title: '测试先行开发',
          description: '先写规格与失败测试，再开始实现。',
        },
        zh: {
          title: '测试先行（通用中文）',
          description: '通用中文简介。',
        },
        en: {
          title: 'Test-first feature (EN)',
          description: 'English locale description.',
        },
      },
    })

    // 精确 locale 命中
    expect(communityName(item, 'zh-CN')).toBe('测试先行开发')
    expect(communityDescription(item, 'zh-CN')).toBe('先写规格与失败测试，再开始实现。')
    // 下划线与大小写容错
    expect(communityName(item, 'zh_cn')).toBe('测试先行开发')

    // 语言前缀回退（zh-TW -> zh）
    expect(communityName(item, 'zh-TW')).toBe('测试先行（通用中文）')
    expect(communityDescription(item, 'zh-TW')).toBe('通用中文简介。')

    // 未覆盖语言回退到默认英文（en）
    expect(communityName(item, 'ja-JP')).toBe('Test-first feature (EN)')
    expect(communityDescription(item, 'ja-JP')).toBe('English locale description.')
  })

  it('缺失对应字段或值为空白时按字段逐级回退到原始 name/description', () => {
    const item = makeItem({
      locales: {
        'zh-CN': {
          title: '测试先行开发',
          description: '   ',
        },
      },
    })

    expect(communityName(item, 'zh-CN')).toBe('测试先行开发')
    // description 为空白，自动回退原始英文简介
    expect(communityDescription(item, 'zh-CN')).toBe(
      'Write the spec and failing tests before implementing.',
    )

    // 无 locales 时直接回退原始值；空 description 返回 null
    const bare = makeItem({ description: '  ' })
    expect(communityName(bare, 'zh-CN')).toBe('Test-first feature')
    expect(communityDescription(bare, 'zh-CN')).toBeNull()
  })

  it('防御原型链属性名（如 constructor / toString），避免误命中对象原型', () => {
    const item = makeItem({ locales: { 'zh-CN': { title: '中文标题' } } })
    expect(communityName(item, 'constructor')).toBe('Test-first feature')
    expect(communityDescription(item, 'toString')).toBe(
      'Write the spec and failing tests before implementing.',
    )
  })
})
