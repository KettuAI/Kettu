import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/** 递归提取 JSON 对象的所有扁平键路径，用于校验多语言文案零缺失。 */
function collectKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = []
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectKeys(v as Record<string, unknown>, next))
    } else {
      keys.push(next)
    }
  }
  return keys.sort()
}

describe('BotWorkbench native shell & design system alignment', () => {
  const workbench = readFileSync(join(import.meta.dirname, 'bot-workbench.tsx'), 'utf8')
  const pagesCss = readFileSync(join(import.meta.dirname, 'bot-pages.css'), 'utf8')
  const panel = readFileSync(join(import.meta.dirname, 'bot-work-panel.tsx'), 'utf8')
  const composer = readFileSync(
    join(import.meta.dirname, '../session/composer/composer.tsx'),
    'utf8',
  )
  const sidebar = readFileSync(join(import.meta.dirname, '../sidebar/bot-group.tsx'), 'utf8')
  const mainArea = readFileSync(join(import.meta.dirname, '../shell/main-area.tsx'), 'utf8')
  const sidePanel = readFileSync(join(import.meta.dirname, '../shell/side-panel-area.tsx'), 'utf8')

  it('lays the Bot page in the real side panel area, keyed by its main chat once it has one', () => {
    expect(workbench).toContain('<SidePanelArea projectPath={projectPath} panel={panel}>')
    expect(workbench).toContain('bot?.mainSessionId ?? botPanel(botId)')
    expect(workbench).not.toContain('ResizablePanelGroup')
    expect(mainArea).toContain('<BotWorkbench key={main.botId} botId={main.botId} />')
  })

  it('shows the main chat in the standard session view under the Bot top bar, so its board opens', () => {
    expect(workbench).toContain('<TopBar')
    expect(workbench).toContain('<SessionView')
    expect(workbench).toContain('header={')
    expect(workbench).not.toContain('hideHeader')
    expect(workbench).toContain('<SidePanelButton')
    expect(workbench).toContain('openBotManage(bot.id)')
  })

  it('puts the Bot folder and level on the bot_main tray, with no projects chip', () => {
    expect(composer).not.toContain('BotProjectsChip')
    expect(composer).toContain('const hideTrayPlace = floatingBoardVisible')
    expect(composer).toContain('<BotSessionLevelMenu sessionId={sessionId} />')
    expect(workbench).toContain('<BotChatLevelMenu')
    expect(workbench).not.toContain('BotProjectsChip')
  })

  it('renders Work and Memory as side panel tabs', () => {
    expect(panel).toContain('export function BotWorkPane')
    expect(panel).toContain('export function BotMemoryPane')
    expect(panel).toContain('<PaneContext')
    expect(panel).toContain('<PaneEmpty')
    expect(sidePanel).toContain("held === 'botWork'")
    expect(sidePanel).toContain("held === 'botMemory'")
  })

  it('keeps sidebar Bot rows flat with native ui-as-side__item instead of elevated white cards', () => {
    expect(sidebar).toContain('ui-as-side__item')
    expect(sidebar).not.toContain('shadow-(--elevation-raised)')
  })

  it('keeps en/bots.json and zh-CN/bots.json keys 100% in sync with zero missing keys', () => {
    const en = JSON.parse(
      readFileSync(join(import.meta.dirname, '../../../../shared/locales/en/bots.json'), 'utf8'),
    ) as Record<string, unknown>
    const zh = JSON.parse(
      readFileSync(join(import.meta.dirname, '../../../../shared/locales/zh-CN/bots.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(collectKeys(zh)).toEqual(collectKeys(en))
  })

  it('subscribes the Memory tab to memory.changed (#3306)', () => {
    expect(panel).toContain('useMemoryChanges(home)')
    expect(panel).toContain('[bot.id, home, memoryChanges]')
  })

  it('wires PromptBox, attachment pipeline, file drop overlay, and standard add menu in the Bot initial empty composer (#3221)', () => {
    expect(workbench).toContain('<PromptBox')
    expect(workbench).toContain('usePromptBox(')
    expect(workbench).toContain('useAddMenu(')
    expect(workbench).toContain('useFileDrop(')
    expect(workbench).toContain('<DropOverlay')
    expect(workbench).toContain('botDraftId(')
    expect(workbench).toContain('attachmentsBlock(')
    expect(workbench).toContain('voice={false}')
    expect(workbench).toContain('voiceInput:')
    expect(workbench).toContain('discardRecording:')
    expect(workbench).toContain('useRecording:')
  })

  it('constrains the empty Bot composer to 600px inside .ks-session, separates top-bar actions from .kp-bar-tools, and keeps empty work panels collapsed', () => {
    expect(workbench).toContain('className="ks-session relative flex h-full min-h-0 flex-col"')
    expect(workbench).toContain('className="kettu-composer kbw-composer"')
    expect(workbench).not.toContain('max-w-(--thread-column)')
    expect(workbench).toContain('className="kbw-bar-actions"')
    expect(workbench).not.toContain('kp-bar-tools')
    expect(workbench).toContain('autoOpen: hasWork && !isNarrowWindow() && !isPhoneWindow()')
    expect(workbench).toContain('seedBotSidePanel(botId, panel,')

    expect(pagesCss).toContain('max-width: var(--bot-empty-composer-w, 600px);')
    expect(pagesCss).toContain('.kbw-bar-actions')
    expect(pagesCss).toContain('gap: 6px;')
    expect(pagesCss).toContain('.kbw-bar-sep:last-child')
    expect(pagesCss).toContain('.kettu-composer .kbw-model-btn')
  })
})
