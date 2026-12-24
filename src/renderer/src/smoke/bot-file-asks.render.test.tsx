import { EditorView } from '@codemirror/view'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BotWorkspaceEntry } from '@shared/bots'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { BotSpacePreview } from '@renderer/features/bots/bot-panel-views'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { useViewStore } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

const BOT_ID = 'release-bot'

let guard: ReturnType<typeof mountGuard>
let composer: EditorView

beforeEach(async () => {
  MotionGlobalConfig.skipAnimations = true
  applyLanguage('en')
  seedStores()
  useViewStore.setState({ main: { kind: 'bot', botId: BOT_ID } })
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  document.getSelection()?.removeAllRanges()
  composer.destroy()
  cleanup()
  document.body.replaceChildren()
  guard.restore()
  MotionGlobalConfig.skipAnimations = false
})

/** Opens `path` in the Bot's file column, beside the composer of the chat `draft`. */
async function open(path: string, content: string, draft = 'bot-main') {
  const box = document.createElement('div')
  box.dataset.composerSession = draft
  document.body.append(box)
  composer = new EditorView({ parent: box })
  useBotsStore.setState({
    readWorkspaceFile: async () => ({
      path,
      content,
      truncated: false,
      size: content.length,
      binary: false,
      workspacePath: '/bots/release',
    }),
  })
  render(
    <TooltipProvider>
      <BotSpacePreview
        bot={useBotsStore.getState().byId[BOT_ID]!}
        entry={{ name: path, path, size: content.length, updatedAt: 1 } as BotWorkspaceEntry}
        currentFolder={null}
        onBack={() => undefined}
      />
    </TooltipProvider>,
    guard.rootOptions,
  )
  await settle()
}

async function select(words: string) {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  let node = walker.nextNode()
  while (node && !node.textContent?.includes(words)) node = walker.nextNode()
  const at = node!.textContent!.indexOf(words)
  const range = document.createRange()
  range.setStart(node!, at)
  range.setEnd(node!, at + words.length)
  document.getSelection()!.removeAllRanges()
  document.getSelection()!.addRange(range)
  // A drag that ends beside the narrow column.
  fireEvent.mouseUp(document.body)
  await screen.findByRole('toolbar', { name: /selected/i })
}

it('asks about words of a Markdown file in the Bot chat', async () => {
  await open('plan.md', '# Plan\n\nShip the beta on Friday.\n')
  await select('beta on Friday')
  fireEvent.click(screen.getByRole('button', { name: /Ask/ }))
  expect(composer.state.doc.toString()).toBe('`plan.md`\n> beta on Friday\n\n')
  expect(screen.queryByRole('toolbar')).toBeNull()
})

it('names the lines of code, and sends a comment to the Bot chat', async () => {
  const queued = vi.fn(async () => ({ itemId: 'q1' }))
  Object.assign(window.kettu, { agents: { request: queued } })
  await open('retry.ts', 'const a = 1\nconst retries = 2\nconst b = 3\n')
  await select('retries = 2')
  fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
  const box = screen.getByRole('textbox', { name: /comment/i })
  fireEvent.change(box, { target: { value: 'Why two?' } })
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: /^Comment/ })))
  await waitFor(() => expect(queued).toHaveBeenCalled())
  const sent = JSON.stringify(queued.mock.calls)
  expect(sent).toContain('bot-main')
  expect(sent).toContain('retry.ts#L2')
  expect(sent).toContain('Why two?')
})

it('asks in a chat with no message yet, which takes no comment', async () => {
  useBotsStore.setState((s) => ({
    byId: { [BOT_ID]: { ...s.byId[BOT_ID]!, mainSessionId: null } },
  }))
  await open('plan.md', 'Ship the beta on Friday.\n', `bot:${BOT_ID}`)
  await select('beta')
  expect(screen.queryByRole('button', { name: 'Comment' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /Ask/ }))
  expect(composer.state.doc.toString()).toContain('> beta')
})

it('offers nothing while the Bot is paused', async () => {
  useBotsStore.setState((s) => ({ byId: { [BOT_ID]: { ...s.byId[BOT_ID]!, paused: true } } }))
  await open('plan.md', 'Ship the beta on Friday.\n')
  await expect(select('beta')).rejects.toThrow()
})
