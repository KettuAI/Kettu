import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resetColorModeForTest,
  showColorMode,
  type ColorMode,
  type ColorModeEnv,
  type ColorModeTransitionLike,
} from './color-mode'

interface Deferred {
  promise: Promise<void>
  resolve: () => void
  reject: (reason?: unknown) => void
}

function createDeferred(): Deferred {
  let resolve!: () => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
  }
}

function createEnv(options: {
  platform?: string
  client?: string
  withViewTransition?: boolean
  syncColorMode?: (mode: ColorMode) => void
}) {
  const root = { dataset: {} as Record<string, string | undefined> }
  const rafQueue: (() => void)[] = []
  const transitions: {
    flip: () => void
    ready: Deferred
    finished: Deferred
    updateCallbackDone: Deferred
  }[] = []

  const env: ColorModeEnv = {
    root,
    requestAnimationFrame: (cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    },
    ...(options.withViewTransition
      ? {
          startViewTransition: (flip: () => void): ColorModeTransitionLike => {
            const ready = createDeferred()
            const finished = createDeferred()
            const updateCallbackDone = createDeferred()
            transitions.push({ flip, ready, finished, updateCallbackDone })
            return {
              ready: ready.promise,
              finished: finished.promise,
              updateCallbackDone: updateCallbackDone.promise,
            }
          },
        }
      : {}),
    ...(options.platform !== undefined || options.client !== undefined
      ? {
          kettu: {
            platform: options.platform,
            client: options.client ?? 'desktop',
            app: options.syncColorMode ? { syncColorMode: options.syncColorMode } : undefined,
          },
        }
      : {}),
  }

  return {
    env,
    root,
    transitions,
    flushRaf: () => {
      const pending = rafQueue.splice(0)
      for (const cb of pending) cb()
    },
  }
}

describe('showColorMode 主题翻转与 Windows 符号色同步时序', () => {
  beforeEach(() => {
    resetColorModeForTest()
  })

  it('Windows 下启用 View Transition 时在 flip 阶段不抢跑，严格对齐到 transition.ready 再同步', async () => {
    const syncColorMode = vi.fn()
    const { env, root, transitions, flushRaf } = createEnv({
      platform: 'win32',
      withViewTransition: true,
      syncColorMode,
    })

    // 首次无淡入初始化立即生效并同步
    showColorMode('dark', false, env)
    expect(root.dataset.theme).toBe('dark')
    expect(syncColorMode).toHaveBeenCalledTimes(1)
    expect(syncColorMode).toHaveBeenLastCalledWith('dark')

    // 重复相同模式保持幂等，不触发新的过渡或 IPC
    showColorMode('dark', true, env)
    expect(transitions).toHaveLength(0)
    expect(syncColorMode).toHaveBeenCalledTimes(1)

    // 切换至浅色：浏览器尚未 ready 前绝不提前发 IPC
    showColorMode('light', true, env)
    expect(transitions).toHaveLength(1)
    transitions[0]!.flip()
    expect(root.dataset.theme).toBe('light')
    expect(root.dataset.switchingTheme).toBe('')
    transitions[0]!.updateCallbackDone.resolve()
    await flushMicrotasks()
    expect(syncColorMode).toHaveBeenCalledTimes(1)

    // 新帧光栅化完成、transition.ready 触发时同步符号色
    transitions[0]!.ready.resolve()
    await flushMicrotasks()
    expect(syncColorMode).toHaveBeenCalledTimes(2)
    expect(syncColorMode).toHaveBeenLastCalledWith('light')

    // 过渡结束两帧后释放 switchingTheme 标记
    transitions[0]!.finished.resolve()
    await flushMicrotasks()
    flushRaf()
    flushRaf()
    expect(root.dataset.switchingTheme).toBeUndefined()
  })

  it('View Transition 因窗口隐藏等原因被跳过时，等待 updateCallbackDone 完成后兜底同步', async () => {
    const syncColorMode = vi.fn()
    const { env, transitions } = createEnv({
      platform: 'win32',
      withViewTransition: true,
      syncColorMode,
    })

    showColorMode('light', true, env)
    expect(transitions).toHaveLength(1)

    // 过渡被跳过（ready reject），在 updateCallbackDone 落定前不提前同步
    transitions[0]!.ready.reject(new Error('skipped'))
    await flushMicrotasks()
    expect(syncColorMode).not.toHaveBeenCalled()

    // flip 执行完毕（updateCallbackDone resolve）后兜底同步一次
    transitions[0]!.flip()
    transitions[0]!.updateCallbackDone.resolve()
    await flushMicrotasks()
    expect(syncColorMode).toHaveBeenCalledTimes(1)
    expect(syncColorMode).toHaveBeenCalledWith('light')
  })

  it('连续快速切换打断前一次 View Transition 时，过期切换不会覆盖最新主题色', async () => {
    const syncColorMode = vi.fn()
    const { env, transitions } = createEnv({
      platform: 'win32',
      withViewTransition: true,
      syncColorMode,
    })

    showColorMode('light', true, env)
    showColorMode('dark', true, env)
    expect(transitions).toHaveLength(2)

    // 第一次过渡被浏览器跳过或迟到 resolve，均不应下发过期的 light
    transitions[0]!.ready.reject(new Error('aborted'))
    transitions[0]!.updateCallbackDone.resolve()
    await flushMicrotasks()
    expect(syncColorMode).not.toHaveBeenCalled()

    // 仅最新一次切换在 ready 时同步 dark
    transitions[1]!.flip()
    transitions[1]!.updateCallbackDone.resolve()
    transitions[1]!.ready.resolve()
    await flushMicrotasks()
    expect(syncColorMode).toHaveBeenCalledTimes(1)
    expect(syncColorMode).toHaveBeenCalledWith('dark')
  })

  it('非 Windows 平台、Web 客户端及无 kettu 宿主环境下均不触发 syncColorMode（零副作用）', async () => {
    for (const cfg of [
      { platform: 'darwin', client: 'desktop' },
      { platform: 'linux', client: 'desktop' },
      { platform: 'win32', client: 'web' },
      { platform: undefined, client: undefined },
    ]) {
      resetColorModeForTest()
      const syncColorMode = vi.fn()
      const { env, transitions } = createEnv({
        ...cfg,
        withViewTransition: true,
        syncColorMode,
      })
      showColorMode('dark', false, env)
      showColorMode('light', true, env)
      transitions[0]!.flip()
      transitions[0]!.updateCallbackDone.resolve()
      transitions[0]!.ready.resolve()
      await flushMicrotasks()
      expect(syncColorMode).not.toHaveBeenCalled()
    }
  })
})
