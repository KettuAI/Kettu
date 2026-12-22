import { describe, expect, it } from 'vitest'
import {
  groupReleaseItemsByArea,
  parseReleaseNotes,
  resolveReleaseAreaId,
} from './release-notes-parser'

const BILINGUAL_NEW_FORMAT = `## What changed

### Highlight
**Unified model routing across providers**
Pick any provider protocol in one menu and let Kettu handle local protocol bridging automatically.

### New
- **Model API** Local protocol bridge: Route agent requests across providers with different wire formats (#1001, #1002)
- **Model API** Streaming telemetry: Record token latency metrics for local API requests (#1003)

### Improved
- **Agents** Combined picker: New sessions and the composer select agent and model in one menu (#1010, #1011)
- **Model API** Provider catalog: Add providers from a catalog and connect them on each agent page; the model menu shows only models (#1012)
- **Custom Area** Smarter shortcuts: Works across panels (#1013)

### Fixed
- **Model API** Provider sessions no longer overwrite subscription plan badges (#1020)
- **Updates** Unpacking zip directory entries without attributes no longer fails (#1021)
- **Model API** Custom model endpoints no longer modify local CLI login files (#1022)
- **Harness** CLI updates now prefer the native \`update\` subcommand (#1023)

## 中文

### 本次重点
**跨服务商统一模型路由**
在同一个菜单里选择任意协议的服务商，Kettu 会在本机自动完成协议转换。

### 新功能
- **模型 API** 本机协议转换：自动转接不同接口协议的服务商请求 (#1001, #1002)
- **模型 API** 流式延迟统计：记录本机模型 API 请求的首字延迟 (#1003)

### 改进
- **智能体** 统一选择器：新建会话和输入框在同一个菜单里选择智能体和模型，切换时高度不再跳动 (#1010, #1011)
- **模型 API** 服务商目录：从目录添加服务商并在智能体页接入；模型菜单只保留模型列表 (#1012)
- **外观** 细节图标优化：更新侧栏与引导页的线条图标 (#1013)

### 修复
- **模型 API** 接入模型 API 的会话不再覆盖订阅套餐标记 (#1020)
- **更新** 解压不带属性的 zip 目录条目不再失败 (#1021)
- **模型 API** 自定义模型端点不再修改本机 CLI 登录配置文件 (#1022)
- **Harness** CLI 更新现在优先使用原生 \`update\` 子命令 (#1023)
`

describe('parseReleaseNotes', () => {
  it('parses the new bilingual format in English with highlight, sections, areas, and PRs', () => {
    const parsed = parseReleaseNotes(BILINGUAL_NEW_FORMAT, 'en')
    expect(parsed.mode).toBe('structured')
    expect(parsed.bilingual).toBe(true)
    expect(parsed.hasAreas).toBe(true)
    expect(parsed.highlight).toEqual({
      title: 'Unified model routing across providers',
      line: 'Pick any provider protocol in one menu and let Kettu handle local protocol bridging automatically.',
    })

    expect(parsed.added).toHaveLength(2)
    expect(parsed.added[0]).toMatchObject({
      category: 'added',
      area: 'Model API',
      areaId: 'model-api',
      lead: 'Local protocol bridge',
      body: 'Route agent requests across providers with different wire formats',
    })
    expect(parsed.added[0]!.prs.map((pr) => pr.number)).toEqual([1001, 1002])

    expect(parsed.improved).toHaveLength(3)
    expect(parsed.improved[1]).toMatchObject({
      area: 'Model API',
      areaId: 'model-api',
      lead: 'Provider catalog',
      // Semicolons inside Improved entries stay intact.
      body: 'Add providers from a catalog and connect them on each agent page; the model menu shows only models',
    })
    expect(parsed.improved[2]).toMatchObject({
      area: 'Custom Area',
      areaId: null,
      lead: 'Smarter shortcuts',
      body: 'Works across panels',
    })

    expect(parsed.fixed).toHaveLength(4)
    expect(parsed.fixed[0]).toMatchObject({
      area: 'Model API',
      areaId: 'model-api',
      lead: null,
      body: 'Provider sessions no longer overwrite subscription plan badges',
    })
    expect(parsed.fixed[3]).toMatchObject({
      area: 'Harness',
      areaId: 'harness',
      lead: null,
      body: 'CLI updates now prefer the native `update` subcommand',
    })
  })

  it('parses the new bilingual format in Chinese with highlight, sections, areas, and PRs', () => {
    const parsed = parseReleaseNotes(BILINGUAL_NEW_FORMAT, 'zh-CN')
    expect(parsed.mode).toBe('structured')
    expect(parsed.bilingual).toBe(true)
    expect(parsed.hasAreas).toBe(true)
    expect(parsed.highlight).toEqual({
      title: '跨服务商统一模型路由',
      line: '在同一个菜单里选择任意协议的服务商，Kettu 会在本机自动完成协议转换。',
    })

    expect(parsed.added).toHaveLength(2)
    expect(parsed.added[0]).toMatchObject({
      area: '模型 API',
      areaId: 'model-api',
      lead: '本机协议转换',
      body: '自动转接不同接口协议的服务商请求',
    })
    expect(parsed.improved[2]).toMatchObject({
      area: '外观',
      areaId: 'appearance',
      lead: '细节图标优化',
    })
    expect(parsed.fixed).toHaveLength(4)
    expect(parsed.fixed[1]).toMatchObject({
      area: '更新',
      areaId: 'updates',
      lead: null,
      body: '解压不带属性的 zip 目录条目不再失败',
    })
  })

  it('omits highlight on patch releases without a highlight section', () => {
    const patchNotes = `## 中文

### 改进
- **智能体** 记住上次的选择：新建会话默认沿用上次选中的智能体和模型 (#1031)

### 修复
- **远程** 中继断线后不再停留在重连状态 (#1034)
- **设置** 设置搜索可以匹配到代理配置项 (#1038)
`
    const parsed = parseReleaseNotes(patchNotes, 'zh-CN')
    expect(parsed.mode).toBe('structured')
    expect(parsed.highlight).toBeNull()
    expect(parsed.hasAreas).toBe(true)
    expect(parsed.added).toHaveLength(0)
    expect(parsed.improved).toHaveLength(1)
    expect(parsed.fixed).toHaveLength(2)
    expect(parsed.fixed.map((item) => item.areaId)).toEqual(['remote', 'settings'])
  })

  it('keeps inferred categories for legacy flat notes without highlight or areas', () => {
    const legacyNotes = `## 中文

桌面端、Web 端与 Daemon 维护更新。

- **新增自定义接口**：模型 API 新增自定义兼容接口（#1040）
- **设置结构整理**：优化设置分区布局并简化配置项（#1041、#1042）
- **修复**：更新时解压不带属性的 zip 目录条目不再失败（#1043）
`
    const parsed = parseReleaseNotes(legacyNotes, 'zh-CN')
    expect(parsed.mode).toBe('structured')
    expect(parsed.highlight).toBeNull()
    expect(parsed.hasAreas).toBe(false)
    expect(parsed.added).toHaveLength(1)
    expect(parsed.added[0]).toMatchObject({
      area: null,
      areaId: null,
      lead: '新增自定义接口',
      body: '模型 API 新增自定义兼容接口',
    })
    expect(parsed.added[0]!.prs.map((pr) => pr.number)).toEqual([1040])
    expect(parsed.improved).toHaveLength(1)
    expect(parsed.improved[0]).toMatchObject({
      area: null,
      lead: '设置结构整理',
    })
    expect(parsed.fixed).toHaveLength(1)
    expect(parsed.fixed[0]).toMatchObject({
      area: null,
      lead: null,
      body: '更新时解压不带属性的 zip 目录条目不再失败',
    })
  })

  it('splits merged fixes bullets at semicolons while respecting code spans and parentheses', () => {
    const zhMerged = `## 中文

- **修复**：接入模型 API 的会话不再覆盖订阅套餐信息（#1050）；自定义端点不再改写本机登录配置（#1051）；修复 \`a;b\` 解析异常（含 HTTP;SOCKS，#1052）；CLI 更新优先使用 \`update\` 子命令（#1053）。
`
    const parsedZh = parseReleaseNotes(zhMerged, 'zh-CN')
    expect(parsedZh.mode).toBe('structured')
    expect(parsedZh.hasAreas).toBe(false)
    expect(parsedZh.fixed).toHaveLength(4)
    expect(parsedZh.fixed[0]).toMatchObject({
      lead: null,
      body: '接入模型 API 的会话不再覆盖订阅套餐信息',
    })
    expect(parsedZh.fixed[0]!.prs.map((pr) => pr.number)).toEqual([1050])
    expect(parsedZh.fixed[1]!.prs.map((pr) => pr.number)).toEqual([1051])
    expect(parsedZh.fixed[2]).toMatchObject({
      lead: null,
      body: '修复 `a;b` 解析异常（含 HTTP;SOCKS）',
    })
    expect(parsedZh.fixed[2]!.prs.map((pr) => pr.number)).toEqual([1052])
    expect(parsedZh.fixed[3]).toMatchObject({
      lead: null,
      body: 'CLI 更新优先使用 `update` 子命令',
    })
    expect(parsedZh.fixed[3]!.prs.map((pr) => pr.number)).toEqual([1053])

    const enMerged = `## What changed

- **Fixes**: First bug fixed (#101); Second bug fixed (#102, thanks @alice); Third bug fixed (#103).
`
    const parsedEn = parseReleaseNotes(enMerged, 'en')
    expect(parsedEn.fixed).toHaveLength(3)
    expect(parsedEn.fixed.map((item) => item.body)).toEqual([
      'First bug fixed',
      'Second bug fixed',
      'Third bug fixed',
    ])
    expect(parsedEn.fixed.map((item) => item.prs.map((pr) => pr.number))).toEqual([
      [101],
      [102],
      [103],
    ])
  })

  it('merges same-area entries within a section in first-seen order', () => {
    const parsed = parseReleaseNotes(BILINGUAL_NEW_FORMAT, 'en')
    const fixedGroups = groupReleaseItemsByArea(parsed.fixed)

    expect(fixedGroups.map((group) => [group.label, group.areaId, group.items.length])).toEqual([
      ['Model API', 'model-api', 2],
      ['Updates', 'updates', 1],
      ['Harness', 'harness', 1],
    ])
    expect(fixedGroups[0]!.items.map((item) => item.prs[0]!.number)).toEqual([1020, 1022])
  })

  it('falls back to markdown only when notes cannot be parsed at all', () => {
    const unparseable = `## What changed

A custom release announcement with a code block:

\`\`\`sh
kettu update
\`\`\`
`
    const parsed = parseReleaseNotes(unparseable, 'en')
    expect(parsed.mode).toBe('markdown')
    expect(parsed.highlight).toBeNull()
    expect(parsed.items).toEqual([])
    expect(parsed.markdown).toContain('kettu update')
  })

  it('splits bilingual notes separated by --- plus Chinese intro and ## 更新内容', () => {
    const notes = `Desktop, Web, and Daemon v0.1.90 Beta release summary.

## What changed

### Highlight
**Saved multi-host workspaces**
Group local and remote computers into saved workspaces.

### New
- **Sidebar** Saved multi-host workspaces: Switch named workspaces from the host switcher (#8362).

### Improved
- **Performance** Thinking blocks: Defer mounting long settled thinking blocks (#8321).

### Fixed
- **Agents** Fixed sub-session follow-up stalls (#8210).

---

桌面端、网页端与守护进程 v0.1.90 Beta 发布说明。

## 更新内容

### 本次重点
**多主机工作区**
可在设置中把多台主机编组为命名工作区。

### 新功能
- **侧边栏** 多主机工作区：通过顶部主机切换器随时切换（#8362）。

### 改进
- **性能** 思考块：长思考块改为展开时再挂载（#8321）。

### 修复
- **智能体** 修复子会话追问卡住（#8210）。
`

    const parsedZh = parseReleaseNotes(notes, 'zh-CN')
    expect(parsedZh.mode).toBe('structured')
    expect(parsedZh.bilingual).toBe(true)
    expect(parsedZh.hasAreas).toBe(true)
    expect(parsedZh.highlight).toEqual({
      title: '多主机工作区',
      line: '可在设置中把多台主机编组为命名工作区。',
    })
    expect(parsedZh.added).toHaveLength(1)
    expect(parsedZh.added[0]).toMatchObject({ area: '侧边栏', lead: '多主机工作区' })
    expect(parsedZh.improved).toHaveLength(1)
    expect(parsedZh.fixed).toHaveLength(1)
    expect(parsedZh.fixed[0]).toMatchObject({ area: '智能体', areaId: 'agents' })

    const parsedEn = parseReleaseNotes(notes, 'en')
    expect(parsedEn.mode).toBe('structured')
    expect(parsedEn.bilingual).toBe(true)
    expect(parsedEn.hasAreas).toBe(true)
    expect(parsedEn.highlight).toEqual({
      title: 'Saved multi-host workspaces',
      line: 'Group local and remote computers into saved workspaces.',
    })
    expect(parsedEn.added).toHaveLength(1)
    expect(parsedEn.added[0]).toMatchObject({
      area: 'Sidebar',
      lead: 'Saved multi-host workspaces',
    })
    expect(parsedEn.improved).toHaveLength(1)
    expect(parsedEn.fixed).toHaveLength(1)
    expect(parsedEn.markdown).not.toContain('桌面端')
  })

  it('splits bilingual notes when ## 更新内容 directly follows English or --- precedes Chinese subsections', () => {
    const directHeading = `## What changed

### New
- **Settings** Direct toggle: Switch quickly (#2001).

## 更新内容

### 新功能
- **设置** 直接开关：快速切换（#2001）。
`
    const zhDirect = parseReleaseNotes(directHeading, 'zh-CN')
    const enDirect = parseReleaseNotes(directHeading, 'en')
    expect(zhDirect.mode).toBe('structured')
    expect(zhDirect.bilingual).toBe(true)
    expect(zhDirect.added[0]).toMatchObject({ area: '设置', areaId: 'settings', lead: '直接开关' })
    expect(enDirect.mode).toBe('structured')
    expect(enDirect.bilingual).toBe(true)
    expect(enDirect.added[0]).toMatchObject({
      area: 'Settings',
      areaId: 'settings',
      lead: 'Direct toggle',
    })

    const hrOnly = `## What changed

### New
- **Remote** Faster relay: Cut reconnect delay (#2002).

---

中文发布导语。

### 新功能
- **远程** 更快中继：缩短重连耗时（#2002）。
`
    const zhHr = parseReleaseNotes(hrOnly, 'zh-CN')
    const enHr = parseReleaseNotes(hrOnly, 'en')
    expect(zhHr.mode).toBe('structured')
    expect(zhHr.bilingual).toBe(true)
    expect(zhHr.added[0]).toMatchObject({ area: '远程', areaId: 'remote', lead: '更快中继' })
    expect(enHr.mode).toBe('structured')
    expect(enHr.bilingual).toBe(true)
    expect(enHr.added[0]).toMatchObject({ area: 'Remote', areaId: 'remote', lead: 'Faster relay' })
  })

  it('keeps single-language Chinese notes with ## 更新内容 non-bilingual and structured', () => {
    const singleZh = `本版本修复了更新体验。

## 更新内容

### 修复
- **更新** 修复检查更新时的缓存刷新（#2010）。
`
    const parsed = parseReleaseNotes(singleZh, 'zh-CN')
    expect(parsed.mode).toBe('structured')
    expect(parsed.bilingual).toBe(false)
    expect(parsed.fixed).toHaveLength(1)
    expect(parsed.fixed[0]).toMatchObject({ area: '更新', areaId: 'updates' })
  })

  it('maps the area names in English and Chinese and returns null for unknown areas', () => {
    expect(resolveReleaseAreaId('Model API')).toBe('model-api')
    expect(resolveReleaseAreaId('Model providers')).toBe('model-api')
    expect(resolveReleaseAreaId('模型 API')).toBe('model-api')
    expect(resolveReleaseAreaId('模型服务商')).toBe('model-api')
    expect(resolveReleaseAreaId('Agents')).toBe('agents')
    expect(resolveReleaseAreaId('智能体')).toBe('agents')
    expect(resolveReleaseAreaId('Settings')).toBe('settings')
    expect(resolveReleaseAreaId('设置')).toBe('settings')
    expect(resolveReleaseAreaId('Remote')).toBe('remote')
    expect(resolveReleaseAreaId('远程')).toBe('remote')
    expect(resolveReleaseAreaId('Updates')).toBe('updates')
    expect(resolveReleaseAreaId('更新')).toBe('updates')
    expect(resolveReleaseAreaId('Harness')).toBe('harness')
    expect(resolveReleaseAreaId('Appearance')).toBe('appearance')
    expect(resolveReleaseAreaId('外观')).toBe('appearance')
    for (const [en, zh, id] of [
      ['Sessions', '会话', 'sessions'],
      ['Composer', '输入框', 'composer'],
      ['Sidebar', '侧栏', 'sidebar'],
      ['Overview', '总览', 'overview'],
      ['Bots', 'Bot', 'bots'],
      ['Routines', '定时任务', 'routines'],
      ['Workflows', '工作流', 'workflows'],
      ['Marketplace', '市场', 'marketplace'],
      ['Artifacts', '产物', 'artifacts'],
      ['Files', '文件', 'files'],
      ['Browser', '浏览器', 'browser'],
      ['Terminal', '终端', 'terminal'],
      ['Git', 'Git', 'git'],
      ['Import', '导入', 'import'],
      ['Sync', '同步', 'sync'],
      ['Usage', '用量', 'usage'],
      ['Web client', '网页版', 'web-client'],
    ] as const) {
      expect(resolveReleaseAreaId(en)).toBe(id)
      expect(resolveReleaseAreaId(zh)).toBe(id)
    }
    expect(resolveReleaseAreaId('Custom Area')).toBeNull()
  })
})
