import { describe, expect, it } from 'vitest'
import {
  DEFAULT_BROWSER_PROXY,
  type BrowserProxySettings,
  type ProxySettings,
} from '@shared/settings'
import {
  advancedProxyBrowserLinkage,
  browserProxyStatusNotice,
  chooseBrowserProxyMode,
  createBrowserProxyDraft,
  displayedBrowserProxyMode,
  liveBrowserProxyIssue,
  saveBrowserProxyDraft,
  syncBrowserProxyDraft,
  updateBrowserProxyNoProxy,
  updateBrowserProxyUrl,
} from './browser-proxy-state'

describe('BrowserProxyRow 交互状态机 (#4579)', () => {
  it('支持三态切换、空 URL 进入草稿聚焦、校验保存与去重', () => {
    let setting: BrowserProxySettings = DEFAULT_BROWSER_PROXY
    let draft = createBrowserProxyDraft(setting)
    expect(displayedBrowserProxyMode(setting, draft)).toBe('follow')

    // 1. 切到 direct 立即产出 patch，再重复点 direct 不重复下发
    const toDirect = chooseBrowserProxyMode(draft, setting, 'direct')
    expect(toDirect.nextSetting).toEqual({ mode: 'direct' })
    setting = toDirect.nextSetting!
    draft = toDirect.draft
    expect(chooseBrowserProxyMode(draft, setting, 'direct').nextSetting).toBeNull()

    // 2. 从 direct 切到 custom（当前 URL 为空）-> 进入草稿态并请求聚焦，不立即写盘
    const toCustomEmpty = chooseBrowserProxyMode(draft, setting, 'custom')
    expect(toCustomEmpty.nextSetting).toBeNull()
    expect(toCustomEmpty.focusUrl).toBe(true)
    draft = toCustomEmpty.draft
    expect(displayedBrowserProxyMode(setting, draft)).toBe('custom')
    expect(browserProxyStatusNotice({ mode: 'environment' }, setting, draft)).toEqual({
      kind: 'custom-draft',
    })

    // 3. 输入带账密 SOCKS5 -> 实时红字拦截且保存被拒
    draft = updateBrowserProxyUrl(draft, 'socks5://user:pass@127.0.0.1:1080')
    expect(liveBrowserProxyIssue(setting, draft)).toBe('socks-credentials')
    expect(browserProxyStatusNotice({ mode: 'environment' }, setting, draft)).toEqual({
      kind: 'custom-socks-credentials',
    })
    const blockedSocks = saveBrowserProxyDraft(draft, setting)
    expect(blockedSocks.nextSetting).toBeNull()
    expect(blockedSocks.draft.urlIssue).toBe('socks-credentials')

    // 4. 输入非法 URL -> 清除旧错，但提交保存时拦截
    draft = updateBrowserProxyUrl(draft, 'not-a-valid-url')
    expect(liveBrowserProxyIssue(setting, draft)).toBeNull()
    const blockedInvalid = saveBrowserProxyDraft(draft, setting)
    expect(blockedInvalid.nextSetting).toBeNull()
    expect(blockedInvalid.draft.urlIssue).toBe('invalid')
    expect(
      browserProxyStatusNotice({ mode: 'environment' }, setting, blockedInvalid.draft),
    ).toEqual({ kind: 'custom-invalid' })

    // 5. 输入合法抓包代理与绕过列表 -> 规范化保存并立即生效
    draft = updateBrowserProxyUrl(blockedInvalid.draft, '  http://127.0.0.1:8899  ')
    draft = updateBrowserProxyNoProxy(draft, '  .internal, 10.0.0.0/8  ')
    const saved = saveBrowserProxyDraft(draft, setting)
    expect(saved.nextSetting).toEqual({
      mode: 'custom',
      url: 'http://127.0.0.1:8899',
      noProxy: '.internal, 10.0.0.0/8',
    })
    setting = saved.nextSetting!
    draft = saved.draft
    expect(browserProxyStatusNotice({ mode: 'environment' }, setting, draft)).toEqual({
      kind: 'custom-active',
    })

    // 重复保存相同值自动去重
    expect(saveBrowserProxyDraft(draft, setting).nextSetting).toBeNull()

    // 6. 切到 follow 再切回 custom 时，保留原输入框 URL 并直接恢复保存
    const toFollow = chooseBrowserProxyMode(draft, setting, 'follow')
    expect(toFollow.nextSetting).toEqual({ mode: 'follow' })
    setting = toFollow.nextSetting!
    draft = toFollow.draft

    const backToCustom = chooseBrowserProxyMode(draft, setting, 'custom')
    expect(backToCustom.nextSetting).toEqual({
      mode: 'custom',
      url: 'http://127.0.0.1:8899',
      noProxy: '.internal, 10.0.0.0/8',
    })
  })

  it('外部设置变更（如智能体调用 change_settings）时正确同步草稿状态', () => {
    const initial = createBrowserProxyDraft({ mode: 'follow' })
    const syncedCustom = syncBrowserProxyDraft(initial, {
      mode: 'custom',
      url: 'http://127.0.0.1:8899',
      noProxy: '.corp',
    })
    expect(syncedCustom).toEqual({
      url: 'http://127.0.0.1:8899',
      noProxy: '.corp',
      choosing: false,
      urlIssue: null,
    })

    // 外部切到带账密 SOCKS（例如历史磁盘恢复）时立即可见错误标记
    const syncedBadSocks = syncBrowserProxyDraft(syncedCustom, {
      mode: 'custom',
      url: 'socks5://alice:pw@127.0.0.1:1080',
      noProxy: '',
    })
    expect(syncedBadSocks.urlIssue).toBe('socks-credentials')

    // 外部切回 direct 时清除 choosing 与报错，但保留上次输入框内容
    const syncedDirect = syncBrowserProxyDraft(
      { ...syncedCustom, choosing: true, urlIssue: 'invalid' },
      { mode: 'direct' },
    )
    expect(syncedDirect).toEqual({
      url: 'http://127.0.0.1:8899',
      noProxy: '.corp',
      choosing: false,
      urlIssue: null,
    })
  })

  it('正确计算浏览器与高级代理的双向联动说明，并对含凭据 URL 脱敏', () => {
    const globalWithCreds: ProxySettings = {
      mode: 'custom',
      url: 'http://corp-user:TopSecret!1@proxy.corp:8080',
      noProxy: '',
      applyToBrowser: true,
    }
    const followDraft = createBrowserProxyDraft({ mode: 'follow' })

    // 浏览器跟随全局且全局开启了 applyToBrowser -> 展示脱敏后的全局代理地址
    const followGlobalNotice = browserProxyStatusNotice(
      globalWithCreds,
      { mode: 'follow' },
      followDraft,
    )
    expect(followGlobalNotice).toEqual({
      kind: 'follow-global-custom',
      redactedUrl: 'http://•••@proxy.corp:8080',
    })
    expect(JSON.stringify(followGlobalNotice)).not.toContain('corp-user')
    expect(JSON.stringify(followGlobalNotice)).not.toContain('TopSecret!1')

    // 全局未开启 applyToBrowser -> 展示跟随系统代理
    expect(
      browserProxyStatusNotice(
        { ...globalWithCreds, applyToBrowser: false },
        { mode: 'follow' },
        followDraft,
      ),
    ).toEqual({ kind: 'follow-system' })

    // 浏览器设为 direct -> 展示直连说明
    expect(
      browserProxyStatusNotice(
        globalWithCreds,
        { mode: 'direct' },
        createBrowserProxyDraft({ mode: 'direct' }),
      ),
    ).toEqual({ kind: 'direct' })

    // 高级 › 代理 联动状态计算
    expect(advancedProxyBrowserLinkage({ mode: 'follow' })).toEqual({ kind: 'follow' })
    expect(advancedProxyBrowserLinkage({ mode: 'direct' })).toEqual({ kind: 'overridden-direct' })
    const customLinkage = advancedProxyBrowserLinkage({
      mode: 'custom',
      url: 'http://alice:BrowserSecret@127.0.0.1:8899',
      noProxy: '',
    })
    expect(customLinkage).toEqual({
      kind: 'overridden-custom',
      redactedUrl: 'http://•••@127.0.0.1:8899',
    })
    expect(JSON.stringify(customLinkage)).not.toContain('alice')
    expect(JSON.stringify(customLinkage)).not.toContain('BrowserSecret')
  })
})
