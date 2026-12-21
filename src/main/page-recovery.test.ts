import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PAGE_RECOVERY_HASH } from '@shared/page-recovery'

const loadRendererMock = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve())
const showMessageBoxMock = vi.fn<(...args: unknown[]) => Promise<{ response: number }>>(() =>
  Promise.resolve({ response: 0 }),
)

vi.mock('electron', () => ({
  app: {
    name: 'Kettu',
    relaunch: vi.fn(),
    quit: vi.fn(),
  },
  dialog: {
    showMessageBox: (...args: unknown[]) => showMessageBoxMock(...args),
  },
}))

vi.mock('./i18n', () => ({
  t: (key: string) => key,
}))

vi.mock('./log', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}))

vi.mock('./renderer', () => ({
  loadRenderer: (...args: unknown[]) => loadRendererMock(...args),
}))

import { configurePageRecovery, revivePage, watchPage } from './page-recovery'

interface FakeWindow {
  win: BrowserWindow
  webContents: EventEmitter & { isCrashed: ReturnType<typeof vi.fn> }
  emitter: EventEmitter
  show: ReturnType<typeof vi.fn>
  focus: ReturnType<typeof vi.fn>
}

function makeFakeWindow(options: { visible?: boolean; crashed?: boolean } = {}): FakeWindow {
  const emitter = new EventEmitter()
  const webContents = Object.assign(new EventEmitter(), {
    isCrashed: vi.fn(() => options.crashed ?? false),
  })
  const show = vi.fn()
  const focus = vi.fn()
  const win = Object.assign(emitter, {
    webContents,
    isDestroyed: vi.fn(() => false),
    isVisible: vi.fn(() => options.visible ?? true),
    isMinimized: vi.fn(() => false),
    restore: vi.fn(),
    show,
    focus,
  }) as unknown as BrowserWindow
  return { win, webContents, emitter, show, focus }
}

describe('page-recovery', () => {
  const restart = vi.fn()
  const quit = vi.fn()
  const beforeReload = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    configurePageRecovery({ restart, quit, quitting: () => false, beforeReload })
  })

  it('reloads with PAGE_RECOVERY_HASH on the first renderer crash and prompts on the second', async () => {
    const { win, webContents } = makeFakeWindow({ visible: true })
    watchPage(win, true)

    webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 })
    expect(beforeReload).toHaveBeenCalledTimes(1)
    expect(beforeReload).toHaveBeenCalledWith(win)
    expect(loadRendererMock).toHaveBeenCalledTimes(1)
    expect(loadRendererMock).toHaveBeenCalledWith(win, 'index', PAGE_RECOVERY_HASH)
    expect(showMessageBoxMock).not.toHaveBeenCalled()

    webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 })
    await Promise.resolve()
    expect(loadRendererMock).toHaveBeenCalledTimes(1)
    expect(showMessageBoxMock).toHaveBeenCalledTimes(1)
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it('reloads with PAGE_RECOVERY_HASH when reviving a hidden crashed window', () => {
    const { win, webContents, emitter, show, focus } = makeFakeWindow({ visible: false })
    watchPage(win, false)

    // Crash twice while hidden: first triggers reload, second marks failed without prompting.
    webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 })
    webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 })
    expect(showMessageBoxMock).not.toHaveBeenCalled()

    beforeReload.mockClear()
    loadRendererMock.mockClear()
    expect(revivePage(win)).toBe(true)
    expect(beforeReload).toHaveBeenCalledTimes(1)
    expect(beforeReload).toHaveBeenCalledWith(win)
    expect(loadRendererMock).toHaveBeenCalledTimes(1)
    expect(loadRendererMock).toHaveBeenCalledWith(win, 'index', PAGE_RECOVERY_HASH)

    emitter.emit('ready-to-show')
    expect(show).toHaveBeenCalledTimes(1)
    expect(focus).toHaveBeenCalledTimes(1)
  })

  it('ignores duplicate crash events while the restart dialog is already open', async () => {
    let resolveDialog!: (value: { response: number }) => void
    showMessageBoxMock.mockImplementationOnce(
      () =>
        new Promise<{ response: number }>((resolve) => {
          resolveDialog = resolve
        }),
    )
    const { win, webContents } = makeFakeWindow({ visible: true })
    watchPage(win, true)

    webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 })
    webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 })
    webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 })
    expect(showMessageBoxMock).toHaveBeenCalledTimes(1)

    resolveDialog({ response: 0 })
    await Promise.resolve()
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it('skips restart/quit if the app started quitting while the dialog was open', async () => {
    let isQuitting = false
    configurePageRecovery({ restart, quit, quitting: () => isQuitting, beforeReload })
    let resolveDialog!: (value: { response: number }) => void
    showMessageBoxMock.mockImplementationOnce(
      () =>
        new Promise<{ response: number }>((resolve) => {
          resolveDialog = resolve
        }),
    )
    const { win, webContents } = makeFakeWindow({ visible: true })
    watchPage(win, true)

    webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 })
    webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 })

    isQuitting = true
    resolveDialog({ response: 0 })
    await Promise.resolve()
    expect(restart).not.toHaveBeenCalled()
    expect(quit).not.toHaveBeenCalled()
  })
})
