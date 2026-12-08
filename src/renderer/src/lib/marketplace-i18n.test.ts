import { describe, expect, it } from 'vitest'
import type { CommunityItem } from '@shared/market-community'
import { WORKFLOW_FORMAT, type WireWorkflowEntry, type Workflow } from '@shared/workflow'
import {
  buildDiscoverAllSections,
  buildSearchBuckets,
  buildWorkflowDiscoverSections,
  communityEntry,
  communityMatches,
  entryDescription,
  type DiscoverSources,
} from '@renderer/features/marketplace/discover-model'
import {
  communityWorkflowDescription,
  communityWorkflowName,
} from '@renderer/features/marketplace/workflow-model'
import { communityScopeKey } from '@renderer/stores/marketplace'

function makeWorkflow(): Workflow {
  return {
    format: WORKFLOW_FORMAT,
    name: 'Test-first feature',
    description: 'Write tests before code.',
    locales: {
      'zh-CN': {
        name: '测试先行开发',
        description: '先写规格与测试，再写实现。',
      },
    },
    sendBackLimit: 3,
    steps: [],
  }
}

function makeCommunityWorkflowItem(overrides: Partial<CommunityItem> = {}): CommunityItem {
  return {
    id: 'wflisting1',
    handle: 'kettu-labs',
    slug: 'test-first-feature',
    name: 'Test-first feature',
    kind: 'workflow',
    description: 'Write tests before code.',
    locales: {
      'zh-CN': {
        title: '测试先行开发',
        description: '先写规格与测试，再写实现。',
      },
    },
    visibility: 'public',
    official: true,
    version: '1.0.0',
    installs: 88,
    updatedAt: '2026-12-08T00:00:00Z',
    ...overrides,
  }
}

function makeSources(overrides: Partial<DiscoverSources> = {}): DiscoverSources {
  return {
    catalog: null,
    catalogPending: false,
    skills: null,
    skillsPending: false,
    workflows: [],
    workflowsPending: false,
    nativePlugins: [],
    search: null,
    communityPages: {},
    ...overrides,
  }
}

describe('marketplace community localization (#4539)', () => {
  it('工作流详情页已加载 workflow.yaml 时优先复用工作流多语言，否则回退 listing.locales', () => {
    const wf = makeWorkflow()
    const listingNoLocales = makeCommunityWorkflowItem({ locales: undefined })

    // 已加载 workflow.yaml：即使云端 listing 未带 locales，也能显示中文名与中文简介
    expect(communityWorkflowName(listingNoLocales, wf, 'zh-CN')).toBe('测试先行开发')
    expect(communityWorkflowDescription(listingNoLocales, wf, 'zh-CN')).toBe(
      '先写规格与测试，再写实现。',
    )

    // workflow.yaml 尚未加载时：直接消费 listing.locales
    const listingWithLocales = makeCommunityWorkflowItem()
    expect(communityWorkflowName(listingWithLocales, null, 'zh-CN')).toBe('测试先行开发')
    expect(communityWorkflowDescription(listingWithLocales, null, 'zh-CN')).toBe(
      '先写规格与测试，再写实现。',
    )

    // 英文界面下回退英文名称与简介
    expect(communityWorkflowName(listingWithLocales, wf, 'en')).toBe('Test-first feature')
    expect(communityWorkflowDescription(listingWithLocales, wf, 'en')).toBe(
      'Write tests before code.',
    )

    // workflow.yaml 缺少目标语言但 listing.locales 有该语言时，不丢失云端翻译
    const wfEnOnly: Workflow = { ...wf, locales: {} }
    expect(communityWorkflowName(listingWithLocales, wfEnOnly, 'zh-CN')).toBe('测试先行开发')
    expect(communityWorkflowDescription(listingWithLocales, wfEnOnly, 'zh-CN')).toBe(
      '先写规格与测试，再写实现。',
    )
  })

  it('communityEntry 与 entryDescription 消费 locales，且搜索同时索引英文原名与本地化名称', () => {
    const item = makeCommunityWorkflowItem()
    const zhEntry = communityEntry(item, 'zh-CN')
    expect(zhEntry.title).toBe('测试先行开发')
    expect(entryDescription(zhEntry, 'zh-CN')).toBe('先写规格与测试，再写实现。')

    const enEntry = communityEntry(item, 'en')
    expect(enEntry.title).toBe('Test-first feature')
    expect(entryDescription(enEntry, 'en')).toBe('Write tests before code.')

    // 搜索在中文和英文界面下均同时命中英文原名与本地化中文名
    expect(communityMatches(item, '测试先行', 'zh-CN')).toBe(true)
    expect(communityMatches(item, 'Test-first', 'zh-CN')).toBe(true)
    expect(communityMatches(item, '测试先行', 'en')).toBe(true)
    expect(communityMatches(item, '写规格', 'zh-CN')).toBe(true)
    expect(communityMatches(item, 'unrelated-keyword', 'zh-CN')).toBe(false)
  })

  it('发现页与搜索桶按目标语言输出标题，并合并已安装工作流自带的 locales', () => {
    // 模拟云端条目暂缺 locales，但本地已安装的同 listing 工作流在 workflow.yaml 中带有中文 locales
    const bareItem = makeCommunityWorkflowItem({ locales: undefined })
    const installed: WireWorkflowEntry = {
      id: 'wf-local-1',
      source: 'community',
      workflow: makeWorkflow(),
      name: 'Test-first feature',
      problems: [],
      approval: 'approved',
      hash: 'deadbeef',
      origin: {
        kind: 'community',
        listingId: bareItem.id,
        version: '1.0.0',
        handle: 'kettu-labs',
        slug: 'test-first-feature',
        official: true,
      },
      file: '/tmp/test-first-feature.yaml',
      addedAt: 1,
      pins: {},
    }

    const src = makeSources({
      workflows: [installed],
      communityPages: {
        [communityScopeKey({})]: {
          signedIn: true,
          items: [bareItem],
          yours: [],
          next: null,
          loading: false,
          error: null,
          moreError: null,
          at: 1,
        },
        [communityScopeKey({ kind: 'workflow' })]: {
          signedIn: true,
          items: [bareItem],
          yours: [],
          next: null,
          loading: false,
          error: null,
          moreError: null,
          at: 1,
        },
      },
    })

    const wfSections = buildWorkflowDiscoverSections(src, 'zh-CN')
    expect(wfSections[0]?.entries[0]?.title).toBe('测试先行开发')

    const allSections = buildDiscoverAllSections(src, 'zh-CN')
    expect(allSections[0]?.entries[0]?.title).toBe('测试先行开发')

    const byZh = buildSearchBuckets(src, '测试先行', null, 'zh-CN')
    expect(byZh.byKind.workflow).toHaveLength(1)
    expect(byZh.byKind.workflow[0]?.title).toBe('测试先行开发')

    const byEn = buildSearchBuckets(src, 'Test-first', null, 'zh-CN')
    expect(byEn.byKind.workflow).toHaveLength(1)
    expect(byEn.byKind.workflow[0]?.title).toBe('测试先行开发')
  })
})
