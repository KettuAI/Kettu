import { describe, expect, it, vi } from 'vitest'
import { applyPatches, type Patch, type SessionStatus, type ThreadState } from './thread'
import {
  finishedThought,
  thoughtNeedsTranslation,
  thoughtScript,
  TranslationRuns,
} from './thought-auto-translate'

const ENGLISH = 'I need to look at the session store before I change how it loads.'
const CHINESE = '我需要先看一下会话存储的实现，再决定怎么修改 loadSession 的逻辑。'

describe('thoughtNeedsTranslation', () => {
  it('takes prose that is not in the interface language', () => {
    expect(thoughtNeedsTranslation(ENGLISH, 'zh-CN')).toBe(true)
    expect(thoughtNeedsTranslation(CHINESE, 'en')).toBe(true)
    expect(
      thoughtNeedsTranslation('まずセッションの読み込みを確認してから直します。', 'zh-CN'),
    ).toBe(true)
    expect(thoughtNeedsTranslation('Сначала нужно проверить загрузку сеанса.', 'en')).toBe(true)
  })

  it('leaves prose in the interface language, with names or labels of another', () => {
    expect(thoughtNeedsTranslation(ENGLISH, 'en')).toBe(false)
    expect(thoughtNeedsTranslation(CHINESE, 'zh-CN')).toBe(false)
    expect(thoughtNeedsTranslation('检查 useEffect 的 dependency array 是否 stable', 'zh-CN')).toBe(
      false,
    )
    expect(thoughtNeedsTranslation(`${ENGLISH} The button says 设置.`, 'en')).toBe(false)
  })

  it('leaves code, short text and mixed text alone', () => {
    const code = '```ts\n// this is a long comment about the store\nconst a = load(b)\n```'
    for (const text of [
      '',
      'Let me check.',
      '好的。',
      code,
      code.slice(0, -4),
      'const total = sum(items.map((item) => item.price)); return total + tax_rate;',
      'src/renderer/src/stores/threads.ts https://example.com/some/long/path',
      '`pnpm install --frozen-lockfile` `pnpm run dev with some words here`',
      'The loader reads settings then 重新加载 every open window',
    ]) {
      expect(thoughtScript(text), text).toBeNull()
      expect(thoughtNeedsTranslation(text, 'zh-CN'), text).toBe(false)
    }
    expect(thoughtNeedsTranslation(`${ENGLISH}\n\n${code}`, 'zh-CN')).toBe(true)
  })
})

function thread(status: SessionStatus): ThreadState {
  return { session: { status }, order: [], byId: {} } as unknown as ThreadState
}

function thought(id: string, streaming: boolean): Patch {
  return { op: 'entry.add', entry: { kind: 'thought', id, markdown: ENGLISH, streaming } }
}

/** Applies the batches as a window does, and lists the thoughts it would translate. */
function finishedIn(start: ThreadState, batches: Patch[][]): string[] {
  const ids: string[] = []
  let state = start
  for (const patches of batches) {
    const next = applyPatches(state, patches)
    const entry = finishedThought(state, next, patches)
    if (entry) ids.push(entry.id)
    state = next
  }
  return ids
}

const close = (id: string): Patch => ({ op: 'entry.update', id, changes: { streaming: false } })

describe('finishedThought', () => {
  it('takes a thought once, when it stops streaming in a running turn', () => {
    expect(
      finishedIn(thread('running'), [
        [thought('a', true)],
        [{ op: 'entry.appendText', id: 'a', text: ' More of it.' }],
        [close('a')],
        [{ op: 'entry.update', id: 'a', changes: { streaming: false } }],
        [thought('b', false)],
      ]),
    ).toEqual(['a', 'b'])
  })

  it('takes one the end of the turn finished', () => {
    expect(
      finishedIn(thread('running'), [
        [thought('a', true)],
        [close('a'), { op: 'session.update', changes: { status: 'ready' } }],
      ]),
    ).toEqual(['a'])
  })

  it('takes none from a replayed thread', () => {
    expect(finishedIn(thread('starting'), [[thought('a', false)], [thought('b', false)]])).toEqual(
      [],
    )
    expect(finishedIn(thread('running'), [[{ op: 'thread.reset' }, thought('a', false)]])).toEqual(
      [],
    )
  })

  it('takes only the newest of those that finished while the window was hidden', () => {
    const patches = ['a', 'b', 'c'].flatMap((id) => [thought(id, true), close(id)])
    expect(finishedIn(thread('running'), [patches])).toEqual(['c'])
  })
})

describe('TranslationRuns', () => {
  it('asks the model once for every window that shows the thought', async () => {
    const runs = new TranslationRuns<string>()
    const model = vi.fn(async () => 'translated')
    const both = [runs.run('k', true, model), runs.run('k', true, model)]
    expect(await Promise.all(both)).toEqual(['translated', 'translated'])
    expect(await runs.run('k', true, model)).toBe('translated')
    expect(await runs.run('k', false, model)).toBe('translated')
    expect(model).toHaveBeenCalledTimes(1)
  })

  it('tries again after a failure only when the user asks', async () => {
    const runs = new TranslationRuns<string>()
    const model = vi.fn(async () => 'translated').mockRejectedValueOnce(new Error('no credit'))
    await expect(runs.run('k', true, model)).rejects.toThrow('no credit')
    await expect(runs.run('k', true, model)).rejects.toThrow('no credit')
    expect(model).toHaveBeenCalledTimes(1)
    expect(await runs.run('k', false, model)).toBe('translated')
    expect(await runs.run('k', true, model)).toBe('translated')
    expect(model).toHaveBeenCalledTimes(2)
  })

  it('keeps manual requests as they were: shared while running, new afterwards', async () => {
    const runs = new TranslationRuns<string>()
    const model = vi.fn(async () => 'translated')
    await Promise.all([runs.run('k', false, model), runs.run('k', false, model)])
    expect(model).toHaveBeenCalledTimes(1)
    await runs.run('k', false, model)
    expect(model).toHaveBeenCalledTimes(2)
  })
})
