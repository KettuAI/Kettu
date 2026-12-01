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
  const panel = readFileSync(join(import.meta.dirname, 'bot-work-panel.tsx'), 'utf8')
  const projectsChip = readFileSync(join(import.meta.dirname, 'bot-projects-chip.tsx'), 'utf8')
  const composer = readFileSync(
    join(import.meta.dirname, '../session/composer/composer.tsx'),
    'utf8',
  )
  const sidebar = readFileSync(join(import.meta.dirname, '../sidebar/bot-group.tsx'), 'utf8')
  const mainArea = readFileSync(join(import.meta.dirname, '../shell/main-area.tsx'), 'utf8')

  it('mounts BotWorkbench as two independent SHEET panels rather than inside a single PageSheet', () => {
    expect(workbench).toContain('ResizablePanelGroup')
    expect(workbench).toContain('kp-resizer app-region-no-drag w-(--sheet-gap)')
    expect(workbench).toContain('SHEET')
    expect(mainArea).toContain('<BotWorkbench key={main.botId} botId={main.botId} />')
    expect(mainArea).not.toMatch(
      /main\.kind === 'bot'[\s\S]{0,120}<PageSheet>\s*<Suspense[\s\S]{0,120}<BotWorkbench/,
    )
  })

  it('uses native TopBar, PanelButton icon tools, BotProjectsChip, and minimal tray on first-chat empty state', () => {
    expect(workbench).toContain('<TopBar')
    expect(workbench).toContain('<PanelButton')
    expect(workbench).toContain('<ChatComposer')
    expect(workbench).toContain('<SendButton')
    expect(workbench).toContain('<BotProjectsChip bot={bot} />')
    expect(workbench).toContain('readPanelOpenPreference()')
    // 空态底托盘不再重复渲染本机名或旧受管项目按钮
    expect(workbench).not.toContain('workbench.authorizedProjects')
  })

  it('mounts BotProjectsChip in bot_main composer and hides SessionPlace / BranchTrayLink in the tray', () => {
    expect(composer).toContain('<BotProjectsChip bot={mainBot} />')
    expect(composer).toContain('const hideTrayPlace = isBotMain || floatingBoardVisible')
    expect(composer).toMatch(/\{!hideTrayPlace && \(\s*<span className="kettu-tray__group">/)
  })

  it('implements reusable BotProjectsChip with explicit computer+project allowlist, Popover, Checkbox, and Manage link without global all-paired switch', () => {
    expect(projectsChip).toContain('<Popover')
    expect(projectsChip).toContain('<Checkbox')
    expect(projectsChip).toContain('useBotsStore.getState().update(bot.id, { authorizedHosts:')
    expect(projectsChip).toContain('openBotEditor(bot.id)')
    expect(projectsChip).not.toContain('<Switch')
    expect(projectsChip).not.toContain("targetMode: 'all'")
  })

  it('uses native kp-pane, kp-head, kp-stabs with 5 compact tabs (Work/Files/Role/Memory/Channels), PaneContext, PaneEmpty, and FilesTab', () => {
    expect(panel).toContain(
      "export type BotPanelTab = 'work' | 'files' | 'role' | 'memory' | 'channels'",
    )
    expect(panel).toContain('kp-pane')
    expect(panel).toContain('kp-head')
    expect(panel).toContain('kp-stabs')
    expect(panel).toContain('<PaneContext')
    expect(panel).toContain('<PaneEmpty')
    expect(panel).toContain('<Switch')
    expect(panel).toContain('<FilesTab')
    expect(panel).toContain("t('files.isolationNote')")
    expect(panel).toContain("t('files.cleanAll')")
    expect(panel).not.toContain('border-dashed')
    expect(panel).not.toContain('tabs.channelsSettings')
  })

  it('keeps BotWorkPanel tab icons visible on hover and focus because those tabs have no close button', () => {
    const affectCss = readFileSync(join(import.meta.dirname, '../../styles/affect.css'), 'utf8')
    expect(panel).toContain('kp-stab__icon')
    expect(panel).not.toContain('kp-stab__x')
    expect(affectCss).toMatch(
      /\.kp-stab:has\(\.kp-stab__x\):is\(:hover,\s*:has\(:focus-visible\)\):not\(\[data-editing\]\)\s+\.kp-stab__icon\s+>\s+:first-child\s*\{/,
    )
    expect(affectCss).not.toMatch(
      /\.kp-stab:is\(:hover,\s*:has\(:focus-visible\)\):not\(\[data-editing\]\)\s+\.kp-stab__icon\s+>\s+:first-child\s*\{/,
    )
    expect(affectCss).toContain('.kp-stab:is([data-selected], :hover) .kp-stab__icon')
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

  it('subscribes MemoryTab to memory.changed and auto-refreshes FilesTab on main turn completion (#3306)', () => {
    expect(panel).toContain('useMemoryChanges(null)')
    expect(panel).toContain('[bot.id, memoryChanges]')
    expect(panel).toContain('mainSessionLastTurnEndedAt')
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
})
