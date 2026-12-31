import { expect, it } from 'vitest'
import { frameScripts } from './long-frame'

const PAGE = 'kettu-app://app/index.html'
const FILE = 'https://kettu.invalid/assets/thread-D4_-9k.js'

it('names the slowest scripts by our own file and what called them', () => {
  expect(
    frameScripts(
      [
        { duration: 6, invokerType: 'module-script', invoker: 'kettu-app://app/assets/index.js' },
        {
          duration: 310.6,
          forcedStyleAndLayoutDuration: 120.4,
          invokerType: 'event-listener',
          invoker: 'DIV#root.onclick',
          sourceURL: FILE,
          sourceFunctionName: 'openRun',
          sourceCharPosition: 48_213,
        },
        {
          duration: 40,
          forcedStyleAndLayoutDuration: 5,
          invoker: 'TimerHandler:setTimeout',
          invokerType: 'user-callback',
          sourceURL: FILE,
          sourceFunctionName: '',
          sourceCharPosition: -1,
        },
        { duration: 5, invoker: 'FrameRequestCallback', invokerType: 'user-callback' },
      ],
      PAGE,
    ),
  ).toEqual({
    forcedMs: 125,
    script: 'thread-D4_-9k.js:openRun',
    scripts: [
      {
        ms: 311,
        forcedMs: 120,
        file: 'thread-D4_-9k.js',
        pos: 48_213,
        fn: 'openRun',
        by: 'DIV.onclick',
      },
      { ms: 40, forcedMs: 5, file: 'thread-D4_-9k.js', by: 'TimerHandler:setTimeout' },
      { ms: 6, by: 'module-script' },
    ],
  })
})

it('leaves out ids, addresses and names that are not ours', () => {
  const { scripts, script } = frameScripts(
    [
      { duration: 9, invoker: 'IMG[src=file:///Users/ann/Plan.png].onload', sourceURL: '' },
      { duration: 8, invoker: 'H2#q3-layoffs.onclick', invokerType: 'event-listener' },
      {
        duration: 7,
        invokerType: 'classic-script',
        invoker: 'https://example.com/secret.js?q=plan',
        sourceURL: 'https://example.com/secret.js?q=plan',
        sourceFunctionName: 'layoffs',
      },
    ],
    PAGE,
  )
  expect(scripts).toEqual([
    { ms: 9, by: 'IMG.onload' },
    { ms: 8, by: 'H2.onclick' },
    { ms: 7, by: 'classic-script' },
  ])
  expect(script).toBe('IMG.onload')
  // A name made from data, on a function of ours.
  const named = { duration: 9, sourceURL: FILE, sourceFunctionName: '/Users/ann/Plan.md' }
  expect(frameScripts([named], PAGE).scripts).toEqual([{ ms: 9, file: 'thread-D4_-9k.js' }])
})
