import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/** Every flattened key path of a JSON object, to check that no locale misses a string. */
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
  const panel = readFileSync(join(import.meta.dirname, 'bot-panel.tsx'), 'utf8')
  const panelViews = readFileSync(join(import.meta.dirname, 'bot-panel-views.tsx'), 'utf8')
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
    expect(workbench).toContain('<BotPanelOpenButton')
    expect(workbench).toContain('openBotManage(bot.id)')
  })

  it('uses native permission mode in composer and empty composer instead of tray level menus', () => {
    expect(composer).not.toContain('BotProjectsChip')
    expect(composer).toContain(
      '<SessionPlace sessionId={sessionId} projectPath={session.projectPath} />',
    )
    expect(composer).not.toContain('hideTrayPlace')
    expect(composer).not.toContain('<BotSessionLevelMenu')
    expect(composer).toContain('useModeControl(mode, set, botModeOptions)')
    expect(composer).toContain('{...modeControl}')
    expect(workbench).not.toContain('<BotChatLevelMenu')
    expect(workbench).toContain('useModeControl(')
    expect(workbench).toContain('<ContextMenu>')
    expect(workbench).toContain('isBotDefaultChat(')
    expect(workbench).toContain('AlertDialog')
    expect(workbench).not.toContain('BotProjectsChip')
  })

  it('shows Tasks, Memory and Space in a Bot panel of its own beside the chat', () => {
    expect(workbench).toContain('<BotPanel bot={bot}')
    expect(panel).toContain('export function BotPanel')
    expect(panel).toContain("className={cn('kp-pane', SHEET)}")
    expect(panel).toContain('<SegmentedControl')
    expect(panelViews).toContain('export function BotMemoryView')
    expect(panelViews).toContain('export function BotSpaceView')
    expect(sidePanel).not.toContain("'botWork'")
    expect(sidePanel).not.toContain("'botMemory'")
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

  it('subscribes the Memory view to memory.changed (#3306)', () => {
    expect(panelViews).toContain('useMemoryChanges(home)')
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
    // Only a new user-opened chat docks its composer at the session column.
    expect(workbench.match(/max-w-\(--thread-column\)/g)).toHaveLength(1)
    expect(workbench).toContain('kbw-chat-dock mx-auto w-full max-w-(--thread-column)')
    expect(pagesCss).toContain('.kbw-chat-dock .kbw-composer')
    expect(workbench).toContain('className="kbw-bar-actions"')
    expect(workbench).not.toContain('kp-bar-tools')
    expect(workbench).toContain('seedBotSidePanel(botId, panel)')

    expect(pagesCss).toContain('max-width: var(--bot-empty-composer-w, 600px);')
    expect(pagesCss).toContain('.kbw-bar-actions')
    expect(pagesCss).toContain('gap: 6px;')
    expect(pagesCss).toContain('.kbw-bar-sep:last-child')
    expect(pagesCss).toContain('.kettu-composer .kbw-model-btn')
  })

  it('aligns Bot panel toggle icon, button styling, header truncation, and glide motion with session side panel', () => {
    expect(panel).toContain('SidebarRightIcon')
    expect(panel).not.toContain('SidebarRight01Icon')
    expect(pagesCss).toContain(".kbp-head .kp-head__toggle[aria-pressed='true']")
    expect(pagesCss).toContain('text-overflow: ellipsis;')
    expect(workbench).toContain('data-glide={glide ?? undefined}')
    expect(workbench).toContain('kp-glide-wing-clip')
    expect(pagesCss).toContain('animation: kp-glide-open-panel 420ms var(--ease) both;')
    expect(pagesCss).toContain('animation: kp-glide-close-panel 420ms var(--ease) both;')
    expect(pagesCss).toContain('animation: kp-glide-close-content 420ms var(--ease) both;')
  })
})
