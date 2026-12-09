import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { SettingFacts, SettingsSnapshot } from '@shared/host-control'
import type { Platform } from '@shared/platform'
import type { CatalogPlugin } from '@shared/settings-catalog'
import enSettings from '@shared/locales/en/settings.json'
import zhSettings from '@shared/locales/zh-CN/settings.json'
import { DEFAULT_SETTINGS, type SettingsFile, type SettingsPatch } from '@shared/settings'
import type { SettingScalar } from '@shared/settings-catalog'
import type { SettingChangeItem, SettingsChangeOutcome } from '@shared/thread'
import { setLocale, tSettings, tSettingsEnglish } from '../i18n'
import { mergeSettings, validateSettingsPatch } from '../../main/settings-schema'
import {
  CHANGE_SETTINGS,
  FIND_SETTINGS,
  OPEN_SETTINGS,
  SettingsTools,
  StaleUndo,
  type LocalFacts,
  type SettingsAnswer,
  type SettingsAsk,
} from './tools'

const CALLER = { sessionId: 's1', project: '/p' }
const SECRET = 'sk-live-0123456789abcdef'

function text(result: CallToolResult): string {
  return result.content.map((part) => ('text' in part ? part.text : '')).join('\n')
}

function harness(
  options: {
    platform?: Platform
    fullAccess?: boolean
    file?: Partial<SettingsFile>
    facts?: SettingFacts
    plugins?: CatalogPlugin[]
    /** What the host reads of the plugins' settings, by tool id. */
    pluginFacts?: SettingFacts
  } = {},
) {
  let file: SettingsFile = { ...structuredClone(DEFAULT_SETTINGS), ...options.file }
  const applied: SettingsPatch[] = []
  const asked: SettingsAsk[] = []
  const recorded: SettingChangeItem[][] = []
  const settled: SettingsChangeOutcome[] = []
  let answer: (given: SettingsAnswer) => void = () => {}
  const snapshot = (): SettingsSnapshot => ({
    file,
    desktop: true,
    facts: { 'sharing.cloudflare': SECRET, ...options.facts },
  })
  const local: LocalFacts = {
    agents: [{ id: 'codex', name: 'Codex', harnessId: 'codex' }],
    harnesses: [{ id: 'codex', name: 'Codex' }],
    modes: { codex: [{ value: 'agent', name: 'Auto' }] },
    plugins: options.plugins ?? [],
    // The host itself only ever sends whether a key is set; a string here must not leak either.
    facts: { 'agents.api-key:codex': SECRET, ...options.pluginFacts },
  }
  const pluginSets: [string, string, SettingScalar][] = []
  const tools = new SettingsTools({
    platform: options.platform ?? 'darwin',
    read: async () => snapshot(),
    apply: async (patch) => {
      // The same checks as the Settings page.
      file = mergeSettings(file, validateSettingsPatch(patch))
      applied.push(patch)
      return snapshot()
    },
    setPluginSetting: async (pluginId, key, value) => {
      pluginSets.push([pluginId, key, value])
      // The host reads the value back from its own record, which the next call sees.
      const id = typeof value === 'boolean' ? 'plugins.switch' : 'plugins.text'
      local.facts[`${id}:${pluginId}:${key}`] = value
    },
    local: async () => local,
    fullAccess: () => options.fullAccess === true,
    ask: (_, ask) => {
      asked.push(ask)
      return { entryId: 'e1', answer: new Promise((resolve) => (answer = resolve)) }
    },
    recorded: (_, items) => {
      recorded.push(items)
      return 'e2'
    },
    settle: (_, __, outcome) => settled.push(outcome),
    open: () => false,
    words: tSettings,
    english: tSettingsEnglish,
  })
  return {
    tools,
    applied,
    asked,
    recorded,
    settled,
    pluginSets,
    file: () => file,
    answer: (given: SettingsAnswer) => answer(given),
  }
}

const change = (tools: SettingsTools, changes: { id: string; value: unknown }[]) =>
  tools.call(CALLER, CHANGE_SETTINGS, { changes })

afterEach(() => {
  setLocale('en')
  vi.useRealTimers()
})

describe('find_settings', () => {
  it('finds rows by English and Chinese words, with their values', async () => {
    const { tools } = harness()
    const found = await tools.call(CALLER, FIND_SETTINGS, { query: 'dark' })
    expect(text(found)).toContain('appearance.color-mode')
    expect(text(found)).toContain('value: System')
    setLocale('zh-CN')
    const zh = await tools.call(CALLER, FIND_SETTINGS, { query: '深色' })
    expect(text(zh)).toContain('appearance.color-mode')
    expect(text(zh)).toContain('颜色模式 (Color mode)')
  })

  it('finds and toggles closeSidePanelWithLastTab in English and Chinese', async () => {
    const { tools, file } = harness({ fullAccess: true })
    const en = await tools.call(CALLER, FIND_SETTINGS, { query: 'last tab' })
    expect(text(en)).toContain('appearance.close-side-panel-with-last-tab')
    expect(text(en)).toContain('value: Off')

    setLocale('zh-CN')
    const zh = await tools.call(CALLER, FIND_SETTINGS, { query: '收起侧边栏' })
    expect(text(zh)).toContain('appearance.close-side-panel-with-last-tab')
    expect(text(zh)).toContain('关闭最后一个标签页时收起侧边栏')

    const toggled = await change(tools, [
      { id: 'appearance.close-side-panel-with-last-tab', value: true },
    ])
    expect(toggled.isError).toBeUndefined()
    expect(file().appearance.closeSidePanelWithLastTab).toBe(true)
  })

  it('finds and toggles appearance.always-on-top in English and Chinese', async () => {
    const { tools, file } = harness({ fullAccess: true })
    const en = await tools.call(CALLER, FIND_SETTINGS, { query: 'always on top' })
    expect(text(en)).toContain('appearance.always-on-top')
    expect(text(en)).toContain('value: Off')

    setLocale('zh-CN')
    const zh = await tools.call(CALLER, FIND_SETTINGS, { query: '窗口置顶' })
    expect(text(zh)).toContain('appearance.always-on-top')
    expect(text(zh)).toContain('窗口置顶')

    const toggled = await change(tools, [{ id: 'appearance.always-on-top', value: true }])
    expect(toggled.isError).toBeUndefined()
    expect(file().appearance.alwaysOnTop).toBe(true)
  })

  it('finds and toggles general.tray-icon in English and Chinese across desktop platforms', async () => {
    const cases = [
      {
        platform: 'darwin' as const,
        queryEn: 'menu bar icon',
        nameEn: enSettings.general.trayIcon.nameMac,
        queryZh: '菜单栏图标',
        nameZh: zhSettings.general.trayIcon.nameMac,
      },
      {
        platform: 'win32' as const,
        queryEn: 'notification area icon',
        nameEn: enSettings.general.trayIcon.nameWindows,
        queryZh: '通知区域图标',
        nameZh: zhSettings.general.trayIcon.nameWindows,
      },
      {
        platform: 'linux' as const,
        queryEn: 'system tray icon',
        nameEn: enSettings.general.trayIcon.nameLinux,
        queryZh: '系统托盘图标',
        nameZh: zhSettings.general.trayIcon.nameLinux,
      },
    ]
    for (const item of cases) {
      setLocale('en')
      const { tools, file } = harness({ platform: item.platform, fullAccess: true })
      const en = await tools.call(CALLER, FIND_SETTINGS, { query: item.queryEn })
      expect(text(en)).toContain('general.tray-icon')
      expect(text(en)).toContain(item.nameEn)
      expect(text(en)).toContain('value: On')

      setLocale('zh-CN')
      const zh = await tools.call(CALLER, FIND_SETTINGS, { query: item.queryZh })
      expect(text(zh)).toContain('general.tray-icon')
      expect(text(zh)).toContain(item.nameZh)

      const hidden = await change(tools, [{ id: 'general.tray-icon', value: false }])
      expect(hidden.isError).toBeUndefined()
      expect(file().general.trayIcon).toBe(false)

      const shown = await change(tools, [{ id: 'general.tray-icon', value: true }])
      expect(shown.isError).toBeUndefined()
      expect(file().general.trayIcon).toBe(true)
    }
  })

  it('finds and toggles terminal.ctrl-copy-paste on Windows and Linux and hides it on macOS', async () => {
    for (const platform of ['win32', 'linux'] as const) {
      setLocale('en')
      const { tools, file } = harness({ platform, fullAccess: true })
      const en = await tools.call(CALLER, FIND_SETTINGS, { query: 'Ctrl+C' })
      expect(text(en)).toContain('terminal.ctrl-copy-paste')
      expect(text(en)).toContain(enSettings.terminal.ctrlCopyPaste.name)
      expect(text(en)).toContain('value: Off')

      setLocale('zh-CN')
      const zhKeyword = zhSettings.terminal.ctrlCopyPaste.keywords.split(' ')[4]!
      const zh = await tools.call(CALLER, FIND_SETTINGS, { query: zhKeyword })
      expect(text(zh)).toContain('terminal.ctrl-copy-paste')
      expect(text(zh)).toContain(zhSettings.terminal.ctrlCopyPaste.name)

      const toggled = await change(tools, [{ id: 'terminal.ctrl-copy-paste', value: true }])
      expect(toggled.isError).toBeUndefined()
      expect(file().terminal.ctrlCopyPaste).toBe(true)
    }

    setLocale('en')
    const mac = harness({ platform: 'darwin', fullAccess: true })
    const macFound = await mac.tools.call(CALLER, FIND_SETTINGS, { query: 'Ctrl+C' })
    expect(text(macFound)).not.toContain('terminal.ctrl-copy-paste')
  })

  it('finds and updates appearance.app-icon in English and Chinese', async () => {
    const { tools, file } = harness({ fullAccess: true })
    const en = await tools.call(CALLER, FIND_SETTINGS, { query: 'app icon' })
    expect(text(en)).toContain('appearance.app-icon')
    expect(text(en)).toContain('value: Kettu')

    setLocale('zh-CN')
    const zh = await tools.call(CALLER, FIND_SETTINGS, { query: '应用图标' })
    expect(text(zh)).toContain('appearance.app-icon')
    expect(text(zh)).toContain('应用图标 (App icon)')

    const updated = await change(tools, [{ id: 'appearance.app-icon', value: 'paper-sheets' }])
    expect(updated.isError).toBeUndefined()
    expect(file().appearance.appIcon).toBe('paper-sheets')
  })

  it('finds and updates appearance.code-size in English and Chinese without changing textSize', async () => {
    const { tools, file } = harness({ fullAccess: true })
    const en = await tools.call(CALLER, FIND_SETTINGS, { query: 'code font size' })
    expect(text(en)).toContain('appearance.code-size')
    expect(text(en)).toContain('value: Default')

    setLocale('zh-CN')
    const zh = await tools.call(CALLER, FIND_SETTINGS, { query: '代码字号' })
    expect(text(zh)).toContain('appearance.code-size')
    expect(text(zh)).toContain('代码字号 (Code size)')

    const updated = await change(tools, [{ id: 'appearance.code-size', value: 'large' }])
    expect(updated.isError).toBeUndefined()
    expect(file().appearance.codeSize).toBe('large')
    expect(file().appearance.textSize).toBe('default')
  })

  it('finds and updates appearance.conversation-width in English and Chinese', async () => {
    const { tools, file } = harness({ fullAccess: true })
    const en = await tools.call(CALLER, FIND_SETTINGS, { query: 'conversation width' })
    expect(text(en)).toContain('appearance.conversation-width')
    expect(text(en)).toContain('value: Standard')

    setLocale('zh-CN')
    const zh = await tools.call(CALLER, FIND_SETTINGS, { query: '会话宽度' })
    expect(text(zh)).toContain('appearance.conversation-width')
    expect(text(zh)).toContain('会话宽度 (Conversation width)')

    const updated = await change(tools, [{ id: 'appearance.conversation-width', value: 'wide' }])
    expect(updated.isError).toBeUndefined()
    expect(file().appearance.conversationWidth).toBe('wide')
  })

  it('finds and toggles codeBlockWrap and codeBlockExpand in English and Chinese', async () => {
    const { tools, file } = harness({ fullAccess: true })
    const wrapEn = await tools.call(CALLER, FIND_SETTINGS, { query: 'wrap code' })
    expect(text(wrapEn)).toContain('appearance.code-block-wrap')
    expect(text(wrapEn)).toContain('value: Off')

    const expandEn = await tools.call(CALLER, FIND_SETTINGS, { query: 'expand long code' })
    expect(text(expandEn)).toContain('appearance.code-block-expand')
    expect(text(expandEn)).toContain('value: Off')

    setLocale('zh-CN')
    const zhWrapName = zhSettings.appearance.codeBlockWrap.name
    const zhExpandName = zhSettings.appearance.codeBlockExpand.name
    const wrapZh = await tools.call(CALLER, FIND_SETTINGS, { query: zhWrapName })
    expect(text(wrapZh)).toContain('appearance.code-block-wrap')
    expect(text(wrapZh)).toContain(zhWrapName)

    const expandZh = await tools.call(CALLER, FIND_SETTINGS, { query: zhExpandName })
    expect(text(expandZh)).toContain('appearance.code-block-expand')
    expect(text(expandZh)).toContain(zhExpandName)

    const toggled = await change(tools, [
      { id: 'appearance.code-block-wrap', value: true },
      { id: 'appearance.code-block-expand', value: true },
    ])
    expect(toggled.isError).toBeUndefined()
    expect(file().appearance.codeBlockWrap).toBe(true)
    expect(file().appearance.codeBlockExpand).toBe(true)
  })

  it('finds general.thinking-translation-model in English and Chinese (#3485)', async () => {
    const { tools } = harness({ fullAccess: true })
    const en = await tools.call(CALLER, FIND_SETTINGS, { query: 'thinking translation model' })
    expect(text(en)).toContain('general.thinking-translation-model')
    expect(text(en)).toContain(enSettings.general.thinkingTranslationModel.name)

    setLocale('zh-CN')
    const zh = await tools.call(CALLER, FIND_SETTINGS, { query: '思考翻译模型' })
    expect(text(zh)).toContain('general.thinking-translation-model')
    expect(text(zh)).toContain(zhSettings.general.thinkingTranslationModel.name)
  })

  it('finds and toggles general.localize-upstream-titles in English and Chinese (#3630)', async () => {
    const { tools, file } = harness({ fullAccess: true })
    const en = await tools.call(CALLER, FIND_SETTINGS, {
      query: 'localize upstream English titles',
    })
    expect(text(en)).toContain('general.localize-upstream-titles')
    expect(text(en)).toContain(enSettings.general.localizeUpstreamTitles.name)
    expect(text(en)).toContain('value: On')

    setLocale('zh-CN')
    const zh = await tools.call(CALLER, FIND_SETTINGS, { query: '自动本地化上游英文标题' })
    expect(text(zh)).toContain('general.localize-upstream-titles')
    expect(text(zh)).toContain(zhSettings.general.localizeUpstreamTitles.name)

    const disabled = await change(tools, [{ id: 'general.localize-upstream-titles', value: false }])
    expect(disabled.isError).toBeUndefined()
    expect(file().general.localizeUpstreamTitles).toBe(false)
  })

  it('finds and updates general.session-title-constraints in English and Chinese (#3815)', async () => {
    const { tools, file } = harness({ fullAccess: true })
    const en = await tools.call(CALLER, FIND_SETTINGS, {
      query: 'session title naming constraints',
    })
    expect(text(en)).toContain('general.session-title-constraints')
    expect(text(en)).toContain(enSettings.general.sessionTitleConstraints.name)

    setLocale('zh-CN')
    const zh = await tools.call(CALLER, FIND_SETTINGS, { query: '会话标题命名约束' })
    expect(text(zh)).toContain('general.session-title-constraints')
    expect(text(zh)).toContain(zhSettings.general.sessionTitleConstraints.name)

    const sample = '始终使用简体中文，12 字以内，保留英文技术词'
    const updated = await change(tools, [
      { id: 'general.session-title-constraints', value: `  ${sample}  ` },
    ])
    expect(updated.isError).toBeUndefined()
    expect(file().general.sessionTitleConstraints).toBe(sample)

    const rejected = await change(tools, [
      { id: 'general.session-title-constraints', value: 'line1\nline2' },
    ])
    expect(rejected.isError).toBe(true)
    expect(file().general.sessionTitleConstraints).toBe(sample)

    const cleared = await change(tools, [{ id: 'general.session-title-constraints', value: '' }])
    expect(cleared.isError).toBeUndefined()
    expect(file().general.sessionTitleConstraints).toBe('')
  })

  it('exposes advanced.scratch-root as read-only path in English and Chinese (#4565)', async () => {
    const customRoot = '/tmp/kettu-scratch-root'
    const { tools } = harness({
      fullAccess: true,
      file: {
        ...DEFAULT_SETTINGS,
        general: { ...DEFAULT_SETTINGS.general, scratchRoot: customRoot },
      },
    })

    const en = await tools.call(CALLER, FIND_SETTINGS, { query: 'no-project session folder' })
    expect(text(en)).toContain('advanced.scratch-root')
    expect(text(en)).toContain(enSettings.advanced.scratchRoot.name)
    expect(text(en)).toContain(customRoot)

    setLocale('zh-CN')
    const zh = await tools.call(CALLER, FIND_SETTINGS, { query: '无项目会话默认目录' })
    expect(text(zh)).toContain('advanced.scratch-root')
    expect(text(zh)).toContain(zhSettings.advanced.scratchRoot.name)

    const blocked = await change(tools, [{ id: 'advanced.scratch-root', value: '/tmp/other' }])
    expect(blocked.isError).toBe(true)
  })

  it('finds and toggles general.web-link-previews in English and Chinese', async () => {
    const { tools, file } = harness({ fullAccess: true })
    const en = await tools.call(CALLER, FIND_SETTINGS, { query: 'web link preview' })
    expect(text(en)).toContain('general.web-link-previews')
    expect(text(en)).toContain('value: On')

    setLocale('zh-CN')
    const zhName = (zhSettings.general as Record<string, { name?: string }>).webLinkPreviews?.name
    expect(zhName).toBeTruthy()
    const zh = await tools.call(CALLER, FIND_SETTINGS, { query: zhName! })
    expect(text(zh)).toContain('general.web-link-previews')
    expect(text(zh)).toContain(`${zhName!} (Automatic web link previews)`)

    const disabled = await change(tools, [{ id: 'general.web-link-previews', value: false }])
    expect(disabled.isError).toBeUndefined()
    expect(file().thread.webLinkPreviews).toBe(false)

    const reenabled = await change(tools, [{ id: 'general.web-link-previews', value: true }])
    expect(reenabled.isError).toBeUndefined()
    expect(file().thread.webLinkPreviews).toBe(true)
  })

  it('finds and toggles general.auto-collapse-after-turn in English and Chinese', async () => {
    const { tools, file } = harness({ fullAccess: true })
    const en = await tools.call(CALLER, FIND_SETTINGS, { query: 'auto-collapse intermediate' })
    expect(text(en)).toContain('general.auto-collapse-after-turn')
    expect(text(en)).toContain('value: Off')

    setLocale('zh-CN')
    const zhName = (zhSettings.general as Record<string, { name?: string }>).autoCollapseAfterTurn
      ?.name
    expect(zhName).toBeTruthy()
    const zh = await tools.call(CALLER, FIND_SETTINGS, { query: zhName! })
    expect(text(zh)).toContain('general.auto-collapse-after-turn')
    expect(text(zh)).toContain(`${zhName!} (Auto-collapse intermediate steps after turn)`)

    const enabled = await change(tools, [{ id: 'general.auto-collapse-after-turn', value: true }])
    expect(enabled.isError).toBeUndefined()
    expect(file().thread.autoCollapseAfterTurn).toBe(true)

    const disabled = await change(tools, [{ id: 'general.auto-collapse-after-turn', value: false }])
    expect(disabled.isError).toBeUndefined()
    expect(file().thread.autoCollapseAfterTurn).toBe(false)
  })

  it('finds and updates optional Chinese fonts independently of primary fonts in English and Chinese', async () => {
    const { tools, file } = harness({ fullAccess: true })
    const en = await tools.call(CALLER, FIND_SETTINGS, { query: 'chinese font' })
    expect(text(en)).toContain('appearance.font-ui-cjk')
    expect(text(en)).toContain('appearance.font-prose-cjk')
    expect(text(en)).toContain('appearance.font-code-cjk')

    setLocale('zh-CN')
    const zh = await tools.call(CALLER, FIND_SETTINGS, { query: '中文字体' })
    expect(text(zh)).toContain('appearance.font-ui-cjk')
    expect(text(zh)).toContain('界面中文字体 (Interface Chinese font)')
    expect(text(zh)).toContain('appearance.font-prose-cjk')
    expect(text(zh)).toContain('appearance.font-code-cjk')

    const setBoth = await change(tools, [
      { id: 'appearance.font-code', value: 'Fira Code' },
      { id: 'appearance.font-code-cjk', value: 'LXGW WenKai' },
    ])
    expect(setBoth.isError).toBeUndefined()
    expect(file().appearance.fonts).toEqual({ code: 'Fira Code', codeCjk: 'LXGW WenKai' })

    const clearCjk = await change(tools, [{ id: 'appearance.font-code-cjk', value: '' }])
    expect(clearCjk.isError).toBeUndefined()
    expect(file().appearance.fonts).toEqual({ code: 'Fira Code' })
  })

  it('fills the placeholders of a row’s words', async () => {
    const { tools } = harness()
    const found = text(await tools.call(CALLER, FIND_SETTINGS, { query: 'zoom' }))
    expect(found).toContain('⌘= and ⌘- work anywhere')
    expect(found).not.toContain('{{')
  })

  it('lists the rows of each agent by its id', async () => {
    const { tools } = harness()
    const all = text(await tools.call(CALLER, FIND_SETTINGS, {}))
    expect(all).toContain('agents.start-mode:codex')
    expect(all).toContain('harnesses.auto-update:codex')
  })

  it('never gives a secret’s value, only whether it is set', async () => {
    const { tools } = harness()
    const all = await tools.call(CALLER, FIND_SETTINGS, {})
    const sharing = await tools.call(CALLER, FIND_SETTINGS, { query: 'cloudflare' })
    const key = await tools.call(CALLER, FIND_SETTINGS, { query: 'key codex' })
    for (const result of [all, sharing, key]) {
      expect(JSON.stringify(result)).not.toContain(SECRET)
    }
    expect(text(sharing)).toContain('value: Set')
  })

  it('hides a proxy’s password and refuses to change a proxy that has one', async () => {
    const proxy = {
      mode: 'custom' as const,
      url: 'http://me:hunter2@proxy.example:8080',
      noProxy: '',
    }
    const { tools, applied } = harness({ fullAccess: true, file: { proxy } })
    const found = await tools.call(CALLER, FIND_SETTINGS, { query: 'proxy' })
    expect(JSON.stringify(found)).not.toContain('hunter2')
    expect(JSON.stringify(found)).not.toContain('me:hunter2')
    const result = await change(tools, [{ id: 'advanced.proxy', value: 'http://other:3128' }])
    expect(result.isError).toBe(true)
    expect(applied).toEqual([])
  })
})

describe('change_settings', () => {
  it('asks in a card outside Full access, and changes only on Change', async () => {
    const { tools, applied, asked, settled, answer, file } = harness()
    vi.useFakeTimers()
    const pending = change(tools, [{ id: 'appearance.color-mode', value: 'dark' }])
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    expect(applied).toEqual([])
    expect(asked[0]!.items[0]).toMatchObject({
      id: 'appearance.color-mode',
      from: { value: 'system', text: 'System' },
      to: { value: 'dark', text: 'Dark' },
    })
    answer({ decision: 'change' })
    const result = await pending
    expect(result.isError).toBeUndefined()
    expect(file().appearance.theme).toBe('dark')
    expect(settled).toEqual([{ kind: 'changed' }])
  })

  it("changes nothing on Don't change", async () => {
    const { tools, applied, asked, answer } = harness()
    const pending = change(tools, [{ id: 'general.restore', value: false }])
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    answer({ decision: 'keep' })
    expect(text(await pending)).toContain("Don't change")
    expect(applied).toEqual([])
  })

  it('returns within a minute, and the same call again waits on the same card', async () => {
    vi.useFakeTimers()
    const { tools, asked, answer } = harness()
    const first = change(tools, [{ id: 'general.restore', value: false }])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(text(await first)).toContain('has not answered')
    const second = change(tools, [{ id: 'general.restore', value: false }])
    await vi.advanceTimersByTimeAsync(0)
    answer({ decision: 'change' })
    expect(text(await second)).toContain('Changed')
    expect(asked).toHaveLength(1)
  })

  it('changes at once in Full access and leaves a line', async () => {
    const { tools, asked, recorded, file } = harness({ fullAccess: true })
    const result = await change(tools, [
      { id: 'appearance.color-mode', value: 'dark' },
      { id: 'appearance.zoom', value: 1.25 },
    ])
    expect(result.isError).toBeUndefined()
    expect(asked).toEqual([])
    expect(recorded[0]!.map((item) => item.id)).toEqual([
      'appearance.color-mode',
      'appearance.zoom',
    ])
    expect(file().appearance).toMatchObject({ theme: 'dark', zoom: 1.25 })
  })

  it('still asks in Full access for a row that widens access, with its warning', async () => {
    const { tools, asked, recorded } = harness({ fullAccess: true })
    void change(tools, [{ id: 'computer-use.enabled', value: true }])
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    expect(recorded).toEqual([])
    expect(asked[0]!.items[0]!.warning).toBeTruthy()
  })

  it('still asks in Full access before agents may type passwords', async () => {
    const { tools, asked, applied, recorded } = harness({ fullAccess: true })
    void change(tools, [{ id: 'general.agent-passwords', value: true }])
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    expect(applied).toEqual([])
    expect(recorded).toEqual([])
    expect(asked[0]!.items[0]!.warning).toContain('type passwords and codes')
  })

  it('still asks in Full access to raise a limit on the sessions agents start', async () => {
    const { tools, asked, applied, recorded } = harness({ fullAccess: true })
    void change(tools, [{ id: 'agents.started-working', value: 8 }])
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    expect(applied).toEqual([])
    expect(recorded).toEqual([])
    expect(asked[0]!.items[0]!.warning).toContain('start more sessions')
  })

  it('lowers a limit on the sessions agents start as the mode allows', async () => {
    const full = harness({ fullAccess: true })
    const result = await change(full.tools, [{ id: 'agents.started-working', value: 2 }])
    expect(result.isError).toBeUndefined()
    expect(full.asked).toEqual([])
    expect(full.file().startedSessions).toMatchObject({ working: 2, reports: 10 })

    const auto = harness()
    void change(auto.tools, [{ id: 'agents.started-reports', value: 5 }])
    await vi.waitFor(() => expect(auto.asked).toHaveLength(1))
    expect(auto.asked[0]!.items[0]!.warning).toBeUndefined()
  })

  it('asks in Full access when one change raises a limit and another lowers one', async () => {
    const { tools, asked } = harness({ fullAccess: true })
    void change(tools, [
      { id: 'agents.started-working', value: 1 },
      { id: 'agents.started-reports', value: 11 },
    ])
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    expect(asked[0]!.items.map((item) => item.warning !== undefined)).toEqual([false, true])
  })

  it('allows tightening nullable bots.maxConcurrent in Full access but asks when clearing it back to unlimited', async () => {
    const { tools, asked, file } = harness({ fullAccess: true })
    // 默认值为 null（无限制），Full access 收紧为有限值无需弹卡。
    expect(file().bots.maxConcurrent).toBeNull()
    const tightened = await change(tools, [{ id: 'agents.bots-max-concurrent', value: 4 }])
    expect(tightened.isError).toBeUndefined()
    expect(asked).toEqual([])
    expect(file().bots.maxConcurrent).toBe(4)

    // 从有限值解除回无限制（null）属于放宽上限，即使 Full access 也必须弹卡确认。
    void change(tools, [{ id: 'agents.bots-max-concurrent', value: null }])
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    expect(asked[0]!.items[0]!.to).toEqual({ value: null, text: 'Unlimited' })
    expect(asked[0]!.items[0]!.warning).toBeDefined()
  })

  it('never changes secrets, paths or actions', async () => {
    const { tools, applied, asked } = harness({ fullAccess: true })
    for (const id of [
      'sharing.cloudflare',
      'agents.api-key:codex',
      'terminal.shell',
      'harnesses.program:codex',
      'git.worktree-root',
      'advanced.remove-sessions',
      'harnesses.install:codex',
      'agents.remove:codex',
      'account.account',
    ]) {
      const result = await change(tools, [{ id, value: '/tmp/x' }])
      expect(result.isError, id).toBe(true)
      expect(JSON.stringify(result)).not.toContain(SECRET)
    }
    expect(applied).toEqual([])
    expect(asked).toEqual([])
  })

  it('refuses a value the row does not take, listing those it does, and changes none', async () => {
    const { tools, applied } = harness({ fullAccess: true })
    const result = await change(tools, [
      { id: 'general.restore', value: false },
      { id: 'appearance.color-mode', value: 'purple' },
    ])
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('"system", "light", "dark"')
    expect(applied).toEqual([])
  })

  it('refuses a row the host does not have, such as a window’s on another host', async () => {
    const { tools, applied } = harness({ fullAccess: true })
    expect((await change(tools, [{ id: 'agents.enabled:nobody', value: true }])).isError).toBe(true)
    expect((await change(tools, [{ id: 'appearance.nothing', value: true }])).isError).toBe(true)
    expect(applied).toEqual([])
  })
})

describe('open_settings', () => {
  it('says where the row is when no window shows the session', async () => {
    const { tools } = harness()
    const result = await tools.call(CALLER, OPEN_SETTINGS, { id: 'appearance.color-mode' })
    expect(text(result)).toContain('Settings › Appearance › Theme › Color mode')
  })
})

describe('undo', () => {
  it('sets the rows back, unless one changed again since', async () => {
    const { tools, recorded, file } = harness({ fullAccess: true })
    await change(tools, [{ id: 'appearance.color-mode', value: 'dark' }])
    await tools.undo(recorded[0]!)
    expect(file().appearance.theme).toBe('system')
    await change(tools, [{ id: 'appearance.color-mode', value: 'light' }])
    await change(tools, [{ id: 'appearance.color-mode', value: 'dark' }])
    await expect(tools.undo(recorded[1]!)).rejects.toBeInstanceOf(StaleUndo)
  })
})

describe("a plugin's settings", () => {
  const PLUGIN = 'p0123456789ab'
  const plugins: CatalogPlugin[] = [
    {
      id: PLUGIN,
      title: 'Acme',
      settings: [
        { key: 'verbose', type: 'boolean', title: 'Verbose logging', description: 'Logs more.' },
        {
          key: 'mode',
          type: 'select',
          title: 'Mode',
          options: [
            { value: 'fast', title: 'Fast' },
            { value: 'deep', title: 'Deep' },
          ],
        },
        { key: 'name', type: 'string', title: 'Display name' },
        { key: 'token', type: 'secret', title: 'Access token' },
      ],
    },
  ]
  const pluginFacts: SettingFacts = {
    [`plugins.switch:${PLUGIN}:verbose`]: false,
    [`plugins.choice:${PLUGIN}:mode`]: 'fast',
    [`plugins.text:${PLUGIN}:name`]: 'Ada',
    [`plugins.secret:${PLUGIN}:token`]: true,
  }

  it('are found with the plugin’s own words, the place and the values they take', async () => {
    const { tools } = harness({ plugins, pluginFacts })
    const found = text(await tools.call(CALLER, FIND_SETTINGS, { query: 'verbose' }))
    expect(found).toContain(`plugins.switch:${PLUGIN}:verbose`)
    expect(found).toContain('Marketplace › Acme › Verbose logging')
    expect(found).toContain('Logs more.')
    expect(found).toContain('value: Off')
    const mode = text(await tools.call(CALLER, FIND_SETTINGS, { query: 'acme mode' }))
    expect(mode).toContain('takes "fast" (Fast), "deep" (Deep)')
  })

  it('give a secret only as set or not set, and never to be changed', async () => {
    const { tools, pluginSets } = harness({ fullAccess: true, plugins, pluginFacts })
    const found = text(await tools.call(CALLER, FIND_SETTINGS, { query: 'access token' }))
    expect(found).toContain('value: Set')
    expect(found).toContain('a secret')
    const result = await change(tools, [{ id: `plugins.secret:${PLUGIN}:token`, value: 'x' }])
    expect(result.isError).toBe(true)
    expect(pluginSets).toEqual([])
  })

  it('are listed only for a plugin the host has, and none without', async () => {
    const { tools } = harness()
    const all = text(await tools.call(CALLER, FIND_SETTINGS, {}))
    expect(all).not.toContain('plugins.switch')
    const result = await change(tools, [{ id: `plugins.switch:${PLUGIN}:verbose`, value: true }])
    expect(result.isError).toBe(true)
  })

  it('change in a card outside Full access, and through the plugin’s own record', async () => {
    const { tools, pluginSets, applied, asked, answer } = harness({ plugins, pluginFacts })
    const pending = change(tools, [{ id: `plugins.switch:${PLUGIN}:verbose`, value: true }])
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    expect(asked[0]!.items[0]).toMatchObject({
      id: `plugins.switch:${PLUGIN}:verbose`,
      place: 'Marketplace › Acme',
      name: 'Verbose logging',
      from: { value: false, text: 'Off' },
      to: { value: true, text: 'On' },
      section: 'marketplace',
      item: PLUGIN,
      row: 'setting-verbose',
    })
    expect(pluginSets).toEqual([])
    answer({ decision: 'change' })
    expect((await pending).isError).toBeUndefined()
    // Not a patch of the settings file: the plugin's record holds it.
    expect(applied).toEqual([])
    expect(pluginSets).toEqual([[PLUGIN, 'verbose', true]])
  })

  it('change at once in Full access, with a line, and refuse a choice the plugin does not offer', async () => {
    const { tools, pluginSets, recorded } = harness({ fullAccess: true, plugins, pluginFacts })
    const bad = await change(tools, [{ id: `plugins.choice:${PLUGIN}:mode`, value: 'slow' }])
    expect(bad.isError).toBe(true)
    expect(text(bad)).toContain('"fast", "deep"')
    const ok = await change(tools, [
      { id: `plugins.choice:${PLUGIN}:mode`, value: 'deep' },
      { id: `plugins.text:${PLUGIN}:name`, value: 'Bea' },
    ])
    expect(ok.isError).toBeUndefined()
    expect(pluginSets).toEqual([
      [PLUGIN, 'mode', 'deep'],
      [PLUGIN, 'name', 'Bea'],
    ])
    expect(recorded[0]!.map((item) => item.name)).toEqual(['Mode', 'Display name'])
  })

  it('are put back by Undo, unless one changed again since', async () => {
    const { tools, pluginSets, recorded } = harness({ fullAccess: true, plugins, pluginFacts })
    await change(tools, [{ id: `plugins.switch:${PLUGIN}:verbose`, value: true }])
    await tools.undo(recorded[0]!)
    expect(pluginSets.at(-1)).toEqual([PLUGIN, 'verbose', false])
    // It holds false again, so a second undo of the same line finds it changed since.
    await expect(tools.undo(recorded[0]!)).rejects.toBeInstanceOf(StaleUndo)
  })

  it('open at the plugin’s page in the Marketplace and the row on it, not in Settings', async () => {
    const { tools } = harness({ plugins, pluginFacts })
    const result = await tools.call(CALLER, OPEN_SETTINGS, { id: `plugins.secret:${PLUGIN}:token` })
    expect(text(result)).toContain('it is in Marketplace › Acme › Access token.')
    expect(text(result)).not.toContain('Settings ›')
  })
})

describe('usage.token-unit catalog entry (#3482)', () => {
  it('finds and updates usage.token-unit in English and Chinese', async () => {
    const { tools, applied, file } = harness({ fullAccess: true })

    const foundEn = await tools.call(CALLER, FIND_SETTINGS, { query: 'K M B' })
    expect(text(foundEn)).toContain('usage.token-unit')
    expect(text(foundEn)).toContain('value: Follow language')

    setLocale('zh-CN')
    const foundZh = await tools.call(CALLER, FIND_SETTINGS, { query: '计量单位' })
    expect(text(foundZh)).toContain('usage.token-unit')
    expect(text(foundZh)).toContain('跟随语言')

    const updated = await change(tools, [{ id: 'usage.token-unit', value: 'kmb' }])
    expect(updated.isError).toBeUndefined()
    expect(applied).toEqual([{ usage: { tokenUnit: 'kmb' } }])
    expect(file().usage.tokenUnit).toBe('kmb')

    const rejected = await change(tools, [{ id: 'usage.token-unit', value: 'metric' }])
    expect(rejected.isError).toBe(true)
  })
})

describe('browser.proxy catalog entry (#4579)', () => {
  it('支持中英文检索、按确认卡片切换三态并支持撤销还原', async () => {
    const { tools, applied, asked, answer, file } = harness({ fullAccess: true })

    // 英文与中文均可检索，默认显示 Follow global / 跟随全局
    const foundEn = text(await tools.call(CALLER, FIND_SETTINGS, { query: 'whistle' }))
    expect(foundEn).toContain('browser.proxy')
    expect(foundEn).toContain('value: Follow global ("follow")')

    setLocale('zh-CN')
    const foundZh = text(await tools.call(CALLER, FIND_SETTINGS, { query: '内置浏览器 代理' }))
    expect(foundZh).toContain('browser.proxy')
    expect(foundZh).toContain('跟随全局 ("follow")')
    setLocale('en')

    // 1. 切到自定义抓包代理（即便 Full access 仍需弹窗确认）
    const toCustom = change(tools, [{ id: 'browser.proxy', value: 'http://127.0.0.1:8899' }])
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    expect(asked[0]!.items[0]).toMatchObject({
      id: 'browser.proxy',
      from: { value: 'follow', text: 'Follow global' },
      to: { value: 'http://127.0.0.1:8899', text: 'http://127.0.0.1:8899' },
      section: 'browser',
      row: 'proxy',
    })
    expect(asked[0]!.items[0]!.warning).toBeTruthy()
    answer({ decision: 'change' })
    expect((await toCustom).isError).toBeUndefined()
    expect(file().browser.proxy).toEqual({
      mode: 'custom',
      url: 'http://127.0.0.1:8899',
      noProxy: '',
    })

    // 2. 更新到另一自定义 URL 时保留已有 noProxy
    const {
      tools: customTools,
      asked: customAsked,
      answer: customAnswer,
      file: customFile,
    } = harness({
      fullAccess: true,
      file: {
        browser: {
          ...DEFAULT_SETTINGS.browser,
          proxy: { mode: 'custom', url: 'http://127.0.0.1:8899', noProxy: '.internal' },
        },
      },
    })
    const updateUrl = change(customTools, [{ id: 'browser.proxy', value: 'http://127.0.0.1:9090' }])
    await vi.waitFor(() => expect(customAsked).toHaveLength(1))
    customAnswer({ decision: 'change' })
    expect((await updateUrl).isError).toBeUndefined()
    expect(customFile().browser.proxy).toEqual({
      mode: 'custom',
      url: 'http://127.0.0.1:9090',
      noProxy: '.internal',
    })

    // 3. 切到不使用代理（direct），支持大小写归一化
    const toDirect = change(tools, [{ id: 'browser.proxy', value: 'DIRECT' }])
    await vi.waitFor(() => expect(asked).toHaveLength(2))
    expect(asked[1]!.items[0]).toMatchObject({
      from: { value: 'http://127.0.0.1:8899' },
      to: { value: 'direct', text: 'No proxy' },
    })
    answer({ decision: 'change' })
    expect((await toDirect).isError).toBeUndefined()
    expect(file().browser.proxy).toEqual({ mode: 'direct' })

    // 4. 传入空字符串或 "follow" 均规范化为跟随全局，且可精确 Undo 回到 direct
    const toFollow = change(tools, [{ id: 'browser.proxy', value: '' }])
    await vi.waitFor(() => expect(asked).toHaveLength(3))
    expect(asked[2]!.items[0]).toMatchObject({
      from: { value: 'direct', text: 'No proxy' },
      to: { value: 'follow', text: 'Follow global' },
    })
    answer({ decision: 'change' })
    expect((await toFollow).isError).toBeUndefined()
    expect(file().browser.proxy).toEqual({ mode: 'follow' })

    await tools.undo(asked[2]!.items)
    expect(file().browser.proxy).toEqual({ mode: 'direct' })
    expect(applied.length).toBeGreaterThanOrEqual(4)
  })

  it('严禁向智能体暴露带账号密码的浏览器代理，并拒绝读取后改写或注入账密/非法 URL', async () => {
    const withCreds = {
      ...DEFAULT_SETTINGS.browser,
      proxy: {
        mode: 'custom' as const,
        url: 'http://alice-secret:SuperPass!42@127.0.0.1:8899',
        noProxy: '.internal',
      },
    }
    const { tools: lockedTools, applied: lockedApplied } = harness({
      fullAccess: true,
      file: { browser: withCreds },
    })

    // find_settings 彻底隐藏用户名与密码
    const found = await lockedTools.call(CALLER, FIND_SETTINGS, { query: 'proxy' })
    const serialized = JSON.stringify(found)
    expect(serialized).not.toContain('alice-secret')
    expect(serialized).not.toContain('SuperPass!42')
    expect(serialized).toContain('http://•••@127.0.0.1:8899')

    // 已含账密的浏览器代理被锁定，拒绝智能体通过 change_settings 修改
    const deniedUpdate = await change(lockedTools, [
      { id: 'browser.proxy', value: 'http://127.0.0.1:9999' },
    ])
    expect(deniedUpdate.isError).toBe(true)
    expect(text(deniedUpdate)).toContain('password')
    expect(lockedApplied).toEqual([])

    // 单令牌形式 token@host 同样被隐藏并锁定
    const { tools: tokenTools } = harness({
      fullAccess: true,
      file: {
        browser: {
          ...DEFAULT_SETTINGS.browser,
          proxy: { mode: 'custom', url: 'http://secret-token-xyz@127.0.0.1:8899', noProxy: '' },
        },
      },
    })
    const foundToken = await tokenTools.call(CALLER, FIND_SETTINGS, { query: 'whistle' })
    expect(JSON.stringify(foundToken)).not.toContain('secret-token-xyz')
    expect((await change(tokenTools, [{ id: 'browser.proxy', value: 'direct' }])).isError).toBe(
      true,
    )

    // 拒绝智能体写入带账密 URL、带账密 SOCKS5 URL 与非法 URL
    const { tools, applied } = harness({ fullAccess: true })
    for (const rejectedValue of [
      'http://user:pass@127.0.0.1:8899',
      'http://token-only@127.0.0.1:8899',
      'socks5://user:pass@127.0.0.1:1080',
      'ftp://127.0.0.1:21',
      'not a proxy',
    ]) {
      const res = await change(tools, [{ id: 'browser.proxy', value: rejectedValue }])
      expect(res.isError).toBe(true)
    }
    expect(applied).toEqual([])
  })
})
