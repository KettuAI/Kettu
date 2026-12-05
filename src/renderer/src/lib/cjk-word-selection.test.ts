import { EditorSelection, EditorState } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { describe, expect, it } from 'vitest'
import {
  createCjkDoubleClickStyle,
  findCjkWordRange,
} from '@renderer/features/session/composer/cjk-words'

function sliceRange(text: string, range: { from: number; to: number } | null): string | null {
  return range ? text.slice(range.from, range.to) : null
}

describe('CJK 鼠标双击按词选区 (#4176)', () => {
  it('双击连续中文句子中的任意字时，仅选中所属词语而非整句', () => {
    const doc = '今天天气真不错，我们去公园散步吧。'
    const state = EditorState.create({ doc })

    // 命中「天气」的「天」(索引 2)
    expect(sliceRange(doc, findCjkWordRange(state, 2, 1, [], 'zh-CN'))).toBe('天气')
    // 命中「天气」的「气」右侧（bias = -1，索引 4）
    expect(sliceRange(doc, findCjkWordRange(state, 4, -1, [], 'zh-CN'))).toBe('天气')
    // 命中「公园」的「公」(索引 11)
    expect(sliceRange(doc, findCjkWordRange(state, 11, 1, [], 'zh-CN'))).toBe('公园')
    // 命中「散步」的「散」(索引 13)
    expect(sliceRange(doc, findCjkWordRange(state, 13, 1, [], 'zh-CN'))).toBe('散步')
  })

  it('中英混排时能正确选中中文词语与英文单词', () => {
    const doc = '使用CodeMirror编写代码'
    const state = EditorState.create({ doc })

    expect(sliceRange(doc, findCjkWordRange(state, 0, 1, [], 'zh-CN'))).toBe('使用')
    expect(sliceRange(doc, findCjkWordRange(state, 5, 1, [], 'zh-CN'))).toBe('CodeMirror')
    expect(sliceRange(doc, findCjkWordRange(state, 12, 1, [], 'zh-CN'))).toBe('编写')
    expect(sliceRange(doc, findCjkWordRange(state, 14, 1, [], 'zh-CN'))).toBe('代码')
  })

  it('标点、空白、纯英文与原子 chip 内部交回 CodeMirror 原生处理（返回 null）', () => {
    const doc = '今天天气，hello world'
    const state = EditorState.create({ doc })

    // 中文标点
    expect(findCjkWordRange(state, 4, 1, [], 'zh-CN')).toBeNull()
    // 空格
    expect(findCjkWordRange(state, 10, 1, [], 'zh-CN')).toBeNull()
    // 纯英文段
    expect(findCjkWordRange(state, 6, 1, [], 'zh-CN')).toBeNull()
    // 位于原子 chip 内部
    expect(findCjkWordRange(state, 2, 1, [{ from: 1, to: 4 }], 'zh-CN')).toBeNull()
  })

  it('不跨越相邻的原子 chip 边界', () => {
    const doc = '查看@file天气预报'
    const state = EditorState.create({ doc })
    const atoms = [{ from: 2, to: 7 }]

    // 紧贴 chip 右侧的「天气」
    expect(sliceRange(doc, findCjkWordRange(state, 7, 1, atoms, 'zh-CN'))).toBe('天气')
    // 紧贴 chip 左侧的「查看」（bias = -1）
    expect(sliceRange(doc, findCjkWordRange(state, 2, -1, atoms, 'zh-CN'))).toBe('查看')
  })

  it('仅接管左键双击（detail === 2），保留单击与三击默认行为，且支持双击按词拖动扩选', () => {
    const doc = '今天天气真不错'
    const state = EditorState.create({ doc })
    const fakeView = {
      state,
      posAndSideAtCoords: ({ x }: { x: number; y: number }) => ({ pos: x, assoc: 1 as const }),
    } as unknown as EditorView

    // 单击、三击和右键均不拦截
    expect(
      createCjkDoubleClickStyle(fakeView, {
        button: 0,
        detail: 1,
        clientX: 2,
        clientY: 0,
      } as MouseEvent),
    ).toBeNull()
    expect(
      createCjkDoubleClickStyle(fakeView, {
        button: 0,
        detail: 3,
        clientX: 2,
        clientY: 0,
      } as MouseEvent),
    ).toBeNull()
    expect(
      createCjkDoubleClickStyle(fakeView, {
        button: 2,
        detail: 2,
        clientX: 2,
        clientY: 0,
      } as MouseEvent),
    ).toBeNull()

    // 双击「天气」（pos = 2）
    const style = createCjkDoubleClickStyle(fakeView, {
      button: 0,
      detail: 2,
      clientX: 2,
      clientY: 0,
    } as MouseEvent)
    expect(style).not.toBeNull()

    const initial = style!.get({ clientX: 2, clientY: 0 } as MouseEvent, false, false)
    expect(doc.slice(initial.main.from, initial.main.to)).toBe('天气')

    // 双击并向右拖动到「不错」（pos = 5），按词扩选到「天气真不错」
    const dragged = style!.get({ clientX: 5, clientY: 0 } as MouseEvent, false, false)
    expect(doc.slice(dragged.main.from, dragged.main.to)).toBe('天气真不错')

    // Shift+双击 extend 应扩展既有选区
    const existing = EditorSelection.create([EditorSelection.range(0, 2)])
    const viewWithSel = {
      state: EditorState.create({ doc, selection: existing }),
      posAndSideAtCoords: ({ x }: { x: number; y: number }) => ({ pos: x, assoc: 1 as const }),
    } as unknown as EditorView
    const extendStyle = createCjkDoubleClickStyle(viewWithSel, {
      button: 0,
      detail: 2,
      clientX: 5,
      clientY: 0,
    } as MouseEvent)
    const extended = extendStyle!.get({ clientX: 5, clientY: 0 } as MouseEvent, true, false)
    expect(doc.slice(extended.main.from, extended.main.to)).toBe('今天天气真不错')
  })
})
