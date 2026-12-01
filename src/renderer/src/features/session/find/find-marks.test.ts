import { afterEach, describe, expect, it } from 'vitest'
import { findItemForEntry, type Item } from '../thread-items'
import {
  entryRangesOf,
  findEntryElement,
  MESSAGE_BODY,
  rangesOf,
  searchBodiesOf,
} from './find-marks'

class FakeNode {
  parentNode: FakeNode | null = null
  childNodes: FakeNode[] = []
  constructor(readonly nodeType: number) {}
}

class FakeText extends FakeNode {
  constructor(public data: string) {
    super(3)
  }
  get length(): number {
    return this.data.length
  }
}

class FakeElement extends FakeNode {
  readonly dataset: Record<string, string> = {}
  readonly attrs = new Map<string, string>()
  readonly classes = new Set<string>()
  constructor(readonly tagName: string) {
    super(1)
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement)
  }

  get childElementCount(): number {
    return this.children.length
  }

  append(...nodes: FakeNode[]): this {
    for (const node of nodes) {
      node.parentNode = this
      this.childNodes.push(node)
    }
    return this
  }

  attr(name: string, value = ''): this {
    this.attrs.set(name, value)
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[camel] = value
    }
    return this
  }

  addClass(...names: string[]): this {
    for (const name of names) this.classes.add(name)
    return this
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name)
  }

  get classList(): { contains: (name: string) => boolean } {
    return { contains: (name) => this.classes.has(name) }
  }

  contains(target: FakeNode): boolean {
    let cur: FakeNode | null = target
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }

  matches(selector: string): boolean {
    return selector
      .split(',')
      .map((s) => s.trim())
      .some((part) => {
        if (part.startsWith('.')) return this.classes.has(part.slice(1))
        const attrMatch = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(part)
        if (attrMatch) {
          const [, name, val] = attrMatch
          if (!this.attrs.has(name!)) return false
          return val === undefined ? true : this.attrs.get(name!) === val
        }
        return false
      })
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = []
    const walk = (node: FakeElement): void => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

class FakeRange {
  startContainer: FakeText | null = null
  startOffset = 0
  endContainer: FakeText | null = null
  endOffset = 0
  setStart(node: FakeText, offset: number): void {
    this.startContainer = node
    this.startOffset = offset
  }
  setEnd(node: FakeText, offset: number): void {
    this.endContainer = node
    this.endOffset = offset
  }
  text(): string {
    if (!this.startContainer || !this.endContainer) return ''
    if (this.startContainer === this.endContainer) {
      return this.startContainer.data.slice(this.startOffset, this.endOffset)
    }
    return `${this.startContainer.data.slice(this.startOffset)}|${this.endContainer.data.slice(0, this.endOffset)}`
  }
}

const saved: Record<string, unknown> = {}

function installRangeDom(): void {
  for (const key of ['document', 'NodeFilter', 'Range', 'HTMLElement', 'Element', 'CSS']) {
    saved[key] = (globalThis as Record<string, unknown>)[key]
  }
  Object.assign(globalThis, {
    NodeFilter: { SHOW_TEXT: 4 },
    Range: FakeRange,
    HTMLElement: FakeElement,
    Element: FakeElement,
    CSS: { escape: (value: string) => value },
    document: {
      createTreeWalker(root: FakeElement) {
        const list: FakeText[] = []
        const walk = (node: FakeNode): void => {
          for (const child of node.childNodes) {
            if (child instanceof FakeText) list.push(child)
            else walk(child)
          }
        }
        walk(root)
        let i = 0
        return {
          nextNode() {
            return i < list.length ? list[i++]! : null
          },
        }
      },
    },
  })
}

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete (globalThis as Record<string, unknown>)[key]
    else (globalThis as Record<string, unknown>)[key] = value
  }
})

describe('find-marks helpers for plan and tool entries', () => {
  it('includes [data-search-body] in MESSAGE_BODY and avoids duplicate nested bodies', () => {
    expect(MESSAGE_BODY).toContain('[data-search-body]')
    const outer = new FakeElement('div').attr('data-search-body', '')
    const inner = new FakeElement('div').attr('data-search-body', '')
    outer.append(inner)
    expect(searchBodiesOf(outer as unknown as Element)).toEqual([outer])
  })

  it('skips inert, hidden, aria-hidden, and sr-only text when computing highlight ranges', () => {
    installRangeDom()
    const root = new FakeElement('div').attr('data-search-body', '')
    const visible = new FakeElement('p').append(new FakeText('Approve plan checkpoint'))
    const hiddenInert = new FakeElement('div')
      .attr('inert', '')
      .append(new FakeText('collapsed checkpoint'))
    const ariaHidden = new FakeElement('span')
      .attr('aria-hidden', 'true')
      .append(new FakeText('glint checkpoint'))
    const srOnly = new FakeElement('span')
      .addClass('sr-only')
      .append(new FakeText('added checkpoint'))
    root.append(visible, hiddenInert, ariaHidden, srOnly)

    const ranges = rangesOf(root as unknown as Element, ['checkpoint']) as unknown as FakeRange[]
    expect(ranges).toHaveLength(1)
    expect(ranges[0]!.text()).toBe('checkpoint')
  })

  it('locates standalone entries, skips virtualized empty placeholders, and locates entries inside run groups', () => {
    installRangeDom()
    const column = new FakeElement('div')
    const virtualized = new FakeElement('div').attr('data-message-id', 'plan-evicted')
    const planItem = new FakeElement('div')
      .attr('data-message-id', 'plan-1')
      .append(new FakeElement('div').attr('data-entry-id', 'plan-1'))
    const stepCard = new FakeElement('div').attr('data-entry-id', 'tool-2')
    const runItem = new FakeElement('div')
      .attr('data-message-id', 'run:tool-1')
      .append(new FakeElement('div').append(stepCard))
    column.append(virtualized, planItem, runItem)

    expect(findEntryElement(column as unknown as HTMLElement, 'plan-evicted')).toBeNull()
    expect(findEntryElement(column as unknown as HTMLElement, 'plan-1')).toBe(planItem)
    expect(findEntryElement(column as unknown as HTMLElement, 'tool-2')).toBe(stepCard)
    expect(findEntryElement(column as unknown as HTMLElement, 'missing')).toBeNull()
  })

  it('resolves thread items for both standalone entries and entries nested in runs or groups', () => {
    const items: Item[] = [
      { key: 'u1', type: 'entry', id: 'u1', turnStart: true, char: 'u' },
      { key: 'run:t1', type: 'run', ids: ['t1', 't2', 't3'], signature: 'ttt' },
      { key: 'group:g1', type: 'group', ids: ['g1', 'g2'] },
      { key: 'plan-1', type: 'entry', id: 'plan-1', turnStart: false, char: 'o' },
    ]
    expect(findItemForEntry(items, 'plan-1')).toBe(3)
    expect(findItemForEntry(items, 't2')).toBe(1)
    expect(findItemForEntry(items, 'run:t1')).toBe(1)
    expect(findItemForEntry(items, 'g2')).toBe(2)
    expect(findItemForEntry(items, 'missing')).toBe(-1)
  })

  it('returns multi-word, duplicate-word, and overlapping-word ranges in strict document order', () => {
    installRangeDom()
    const root = new FakeElement('div')
      .attr('data-agent-message', '')
      .append(
        new FakeElement('p').append(new FakeText('The MENU at the café lists a second Cafe menu')),
      )

    const multi = rangesOf(root as unknown as Element, ['cafe', 'menu']) as unknown as FakeRange[]
    expect(multi.map((r) => r.text())).toEqual(['MENU', 'café', 'Cafe', 'menu'])

    const dup = rangesOf(root as unknown as Element, ['cafe', 'cafe']) as unknown as FakeRange[]
    expect(dup.map((r) => r.text())).toEqual(['café', 'Cafe'])

    const overlapRoot = new FakeElement('div')
      .attr('data-agent-message', '')
      .append(new FakeText('foobar and FOO'))
    const overlap = rangesOf(overlapRoot as unknown as Element, [
      'foo',
      'foobar',
    ]) as unknown as FakeRange[]
    expect(overlap.map((r) => r.text())).toEqual(['foobar', 'FOO'])
  })

  it('collects entryRangesOf across multiple search bodies in document order and respects limits', () => {
    installRangeDom()
    const entry = new FakeElement('div')
      .attr('data-message-id', 'tool-1')
      .append(
        new FakeElement('div')
          .attr('data-search-body', '')
          .append(new FakeText('第一处失效和第二处失效')),
        new FakeElement('div').attr('data-search-body', '').append(new FakeText('第三处失效')),
      )

    const all = entryRangesOf(entry as unknown as Element, ['失效']) as unknown as FakeRange[]
    expect(all).toHaveLength(3)
    expect(all.map((r) => r.text())).toEqual(['失效', '失效', '失效'])
    expect(all[0]!.startOffset).toBe(3)
    expect(all[1]!.startOffset).toBe(9)
    expect(all[2]!.startOffset).toBe(3)

    const limited = entryRangesOf(
      entry as unknown as Element,
      ['失效'],
      2,
    ) as unknown as FakeRange[]
    expect(limited).toHaveLength(2)
  })
})
