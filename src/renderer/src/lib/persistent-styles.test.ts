import { beforeEach, describe, expect, it } from 'vitest'
import {
  ensurePersistentStyle,
  resetPersistentStylesForTest,
  type PersistentStyleTarget,
} from './persistent-styles'

interface FakeNode {
  tagName: string
  rel?: string
  dataset: Record<string, string | undefined>
  textContent: string | null
}

function createFakeDocument(initial: FakeNode[] = []) {
  const children: FakeNode[] = [...initial]
  const target: PersistentStyleTarget = {
    head: {
      children: children as unknown as ArrayLike<Element> & Iterable<Element>,
      querySelector(selector: string) {
        const match = selector.match(/style\[data-kettu-sheet="([^"]+)"\]/)
        if (!match) return null
        return (
          (children.find(
            (n) => n.tagName === 'STYLE' && n.dataset.kettuSheet === match[1],
          ) as unknown as Element) ?? null
        )
      },
      insertBefore<T extends Node>(node: T, ref: Node | null): T {
        const fake = node as unknown as FakeNode
        if (!ref) {
          children.push(fake)
        } else {
          const idx = children.indexOf(ref as unknown as FakeNode)
          if (idx === -1) children.push(fake)
          else children.splice(idx, 0, fake)
        }
        return node
      },
    },
    createElement(tagName: 'style') {
      return {
        tagName: tagName.toUpperCase(),
        dataset: {},
        textContent: '',
      } as unknown as HTMLStyleElement
    },
  }
  return { target, children }
}

describe('ensurePersistentStyle 常驻样式表注入', () => {
  beforeEach(() => {
    resetPersistentStylesForTest()
  })

  it('按固定级联顺序注入且始终位于应用自定义 CSS 之前', () => {
    const appLink: FakeNode = {
      tagName: 'LINK',
      rel: 'stylesheet',
      dataset: {},
      textContent: null,
    }
    const appInline: FakeNode = {
      tagName: 'STYLE',
      dataset: {},
      textContent: '.k-custom {}',
    }
    const { target, children } = createFakeDocument([appLink, appInline])

    // 故意乱序注入，验证最终仍严格按预设级联顺序排列，并处于应用样式之前
    ensurePersistentStyle('ui-screen-integrations', '.integrations {}', target)
    ensurePersistentStyle('ui-settings-security', '.security {}', target)
    ensurePersistentStyle('ui-app-shell', '.shell {}', target)
    ensurePersistentStyle('ui-settings-general', '.general {}', target)

    expect(children.map((n) => n.dataset.kettuSheet ?? n.tagName)).toEqual([
      'ui-app-shell',
      'ui-settings-general',
      'ui-settings-security',
      'ui-screen-integrations',
      'LINK',
      'STYLE',
    ])
  })

  it('重复注入相同样式表保持幂等，不产生重复节点', () => {
    const { target, children } = createFakeDocument()

    ensurePersistentStyle('ui-settings-general', '.general {}', target)
    ensurePersistentStyle('ui-settings-general', '.general {}', target)
    ensurePersistentStyle('ui-settings-general', '', target)

    expect(children).toHaveLength(1)
    expect(children[0]!.dataset.kettuSheet).toBe('ui-settings-general')
  })
})
