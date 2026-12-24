import { beforeAll, expect, it } from 'vitest'
import { settingsOn, SYSTEM_WORDS } from './settings-search-system'

let settings: Awaited<ReturnType<typeof settingsOn>>

beforeAll(async () => {
  settings = await settingsOn('win32')
}, 60_000)

it('finds only what it has', async () => {
  settings.seed('en')
  const english = await settings.search(SYSTEM_WORDS.map(([word]) => word))
  expect(english.limited).toEqual({
    tray: ['When you close the window'],
    taskbar: ['When you close the window', 'Show a count on the taskbar button'],
    'Ctrl+C': ['Use Ctrl+C / Ctrl+V to copy and paste'],
  })
  expect(english.all['open at login']).toEqual(['Open at login'])
  expect(english.all.registry).toEqual([])

  settings.seed('zh-CN')
  const chinese = await settings.search(SYSTEM_WORDS.map(([, word]) => word))
  expect(chinese.limited).toEqual({
    托盘: ['关闭窗口时'],
    任务栏: ['关闭窗口时', '在任务栏按钮上显示数字角标'],
    复制: ['使用 Ctrl+C / Ctrl+V 复制和粘贴'],
  })
  expect(chinese.all['登录时启动']).toEqual(['开机自启动'])
  expect(chinese.all['注册表']).toEqual([])
})

it('draws the rows only some systems have', () => {
  settings.seed()
  expect(settings.limitedRows()).toEqual([
    'computer-use.windows',
    'general.close-window',
    'notifications.badge',
    'remote.remote-desktop',
    'terminal.ctrl-copy-paste',
  ])
})
