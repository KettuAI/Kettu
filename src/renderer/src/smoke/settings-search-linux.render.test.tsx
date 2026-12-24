import { beforeAll, expect, it } from 'vitest'
import { settingsOn, SYSTEM_WORDS } from './settings-search-system'

let settings: Awaited<ReturnType<typeof settingsOn>>

beforeAll(async () => {
  settings = await settingsOn('linux')
}, 60_000)

it('finds only what it has', async () => {
  settings.seed('en')
  const english = await settings.search(SYSTEM_WORDS.map(([word]) => word))
  expect(english.limited).toEqual({
    tray: ['When you close the window'],
    taskbar: ['When you close the window'],
    'Ctrl+C': ['Use Ctrl+C / Ctrl+V to copy and paste'],
  })
  expect(english.all['open at login']).toEqual(['Open at login'])
  expect(english.all.registry).toEqual([])

  settings.seed('zh-CN')
  const chinese = await settings.search(SYSTEM_WORDS.map(([, word]) => word))
  expect(chinese.limited).toEqual({
    托盘: ['关闭窗口时'],
    任务栏: ['关闭窗口时'],
    复制: ['使用 Ctrl+C / Ctrl+V 复制和粘贴'],
  })
  expect(chinese.all['登录时启动']).toEqual(['开机自启动'])
  expect(chinese.all['注册表']).toEqual([])
})

it('draws the rows only some systems have', () => {
  settings.seed()
  expect(settings.limitedRows()).toEqual(['general.close-window', 'terminal.ctrl-copy-paste'])
})

it('goes by a paired computer for what is set there, and by this one for its own', () => {
  settings.seed()
  settings.pair('studio', 'darwin')
  expect(settings.limitedRows('studio')).toEqual([
    'general.close-window',
    'system-permissions.accessibility',
    'system-permissions.full-disk-access',
    'system-permissions.screen-recording',
    'terminal.ctrl-copy-paste',
  ])
})
