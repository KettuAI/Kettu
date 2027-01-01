import { useRef } from 'react'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DOMParser, DOMSerializer } from '@tiptap/pm/model'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import MarkdownReader from '@renderer/features/files/markdown-reader'
import { useTableSlide } from '@renderer/features/session/markdown/table-slide'
import { applyLanguage } from '@renderer/lib/i18n'
import { DocumentCodec } from '@renderer/viewers/document/markdown-doc'
import { mountGuard, seedStores, settle } from './fixtures'

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  guard.restore()
})

const LONG_TOKEN = 'UNBREAKABLE_WIDE_CELL_TOKEN_'.repeat(6)

const README_WITH_IMAGE_TABLES = [
  '# Tables',
  '',
  '| Name | Photo | Notes |',
  '| --- | --- | --- |',
  `| Cat | ![cat](cat.png) | ${LONG_TOKEN} |`,
  '',
  '| Name | Photo | Notes |',
  '| --- | --- | --- |',
  `| Dog | <img src="dog.png" alt="dog" width="80" /> | ${LONG_TOKEN} |`,
  '',
  '<table>',
  '  <thead><tr><th>Name</th><th>Photo</th><th>Notes</th></tr></thead>',
  `  <tbody><tr><td>Fox</td><td><img src="fox.png" alt="fox" /></td><td>${LONG_TOKEN}</td></tr></tbody>`,
  '</table>',
  '',
  '| C1 | C2 | C3 | C4 | C5 | C6 | C7 | C8 |',
  '| --- | --- | --- | --- | --- | --- | --- | --- |',
  '| a | b | c | d | e | f | g | h |',
].join('\n')

describe('Markdown preview tables with images share .tableWrapper (#11815)', () => {
  it('wraps every table in MarkdownReader (Markdown image, HTML img, HTML table, and plain table) in a single .tableWrapper', async () => {
    const { container } = render(
      <TooltipProvider>
        <MarkdownReader
          viewKey="tables-with-images"
          text={README_WITH_IMAGE_TABLES}
          preview={null}
          path="README.md"
          sessionId={null}
          agent={null}
          canComment={false}
          queued={false}
          onSelect={() => {}}
          onComment={async () => {}}
          onAsk={() => {}}
        />
      </TooltipProvider>,
      guard.rootOptions,
    )

    await waitFor(() => expect(container.querySelectorAll('.kd-prose table')).toHaveLength(4))

    const tables = [...container.querySelectorAll<HTMLTableElement>('.kd-prose table')]
    for (const table of tables) {
      expect(table.parentElement?.classList.contains('tableWrapper')).toBe(true)
      expect(table.parentElement?.parentElement?.classList.contains('tableWrapper')).toBe(false)
    }
  })

  it('wraps tables serialized by DocumentViewer schema (including image tables in rawBlock) and keeps Markdown round-trip and paste intact', () => {
    const docCodec = new DocumentCodec()
    const md = [
      '| Name | Photo | Notes |',
      '| --- | --- | --- |',
      `| Cat | ![cat](cat.png) | ${LONG_TOKEN} |`,
    ].join('\n')

    // Editable/view DocumentViewer keeps the table as rawBlock so saving changes zero bytes.
    const read = docCodec.read(md)
    const doc = docCodec.schema.nodeFromJSON(read.content)
    const base = docCodec.base(read, doc)
    expect(docCodec.write(doc, base).text).toBe(md)

    // Serializing the rawBlock table via DOMSerializer wraps it in .tableWrapper with colgroup.
    const rawDoc = docCodec.schema.nodeFromJSON({ type: 'doc', content: docCodec.nodesOf(md) })
    const host = document.createElement('div')
    host.append(DOMSerializer.fromSchema(docCodec.schema).serializeFragment(rawDoc.content))
    const table = host.querySelector('table')
    expect(table).not.toBeNull()
    expect(table!.parentElement?.classList.contains('tableWrapper')).toBe(true)
    expect(table!.querySelectorAll('colgroup col')).toHaveLength(3)

    // Pasting serialized table HTML back into the editable schema parses cleanly as a table node.
    const plainMd = '| A | B |\n| --- | --- |\n| 1 | 2 |'
    const plainRead = docCodec.read(plainMd)
    const plainDoc = docCodec.schema.nodeFromJSON(plainRead.content)
    const clip = document.createElement('div')
    clip.append(DOMSerializer.fromSchema(docCodec.schema).serializeFragment(plainDoc.content))
    expect(clip.querySelector('table')?.parentElement?.classList.contains('tableWrapper')).toBe(
      true,
    )
    const pasted = DOMParser.fromSchema(docCodec.schema).parse(clip)
    expect(pasted.childCount).toBe(1)
    expect(pasted.child(0).type.name).toBe('table')
    expect(docCodec.canonical(pasted.child(0).toJSON())).toBe(
      docCodec.canonical(plainDoc.child(0).toJSON()),
    )
  })
})

describe('useTableSlide batched layout', () => {
  function SlideFixture({ id }: { id: string }) {
    const scroller = useRef<HTMLDivElement>(null)
    const table = useRef<HTMLTableElement>(null)
    const slide = useTableSlide(scroller, table, null, id)
    return (
      <div ref={scroller} data-slide-fixture={id} data-slides={String(slide.slides)}>
        <table ref={table} style={{ ['--table-room' as string]: '200px' }}>
          <thead>
            <tr>
              <th>Col A</th>
              <th>Col B</th>
              <th>Col C</th>
            </tr>
          </thead>
        </table>
      </div>
    )
  }

  function stubWideGeometry(scroller: HTMLElement, table: HTMLTableElement, scrollLeft = 0) {
    let curLeft = scrollLeft
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, get: () => 200 })
    Object.defineProperty(scroller, 'scrollWidth', { configurable: true, get: () => 520 })
    Object.defineProperty(scroller, 'scrollLeft', {
      configurable: true,
      get: () => curLeft,
      set: (v: number) => {
        curLeft = v
      },
    })
    const cells = Array.from(table.querySelectorAll<HTMLElement>('thead tr th'))
    const lefts = [0, 140, 320]
    const widths = [116, 156, 200]
    cells.forEach((cell, i) => {
      Object.defineProperty(cell, 'offsetLeft', { configurable: true, get: () => lefts[i] })
      Object.defineProperty(cell, 'offsetWidth', { configurable: true, get: () => widths[i] })
    })
    Object.defineProperty(table, 'tHead', {
      configurable: true,
      get: () => ({ rows: [{ cells }] }),
    })
  }

  it('batches multiple wide tables in one rAF, restores explicit default --table-gap, and preserves scrollLeft', () => {
    const rafQueue: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    const { container } = render(
      <>
        <SlideFixture id="t1" />
        <SlideFixture id="t2" />
      </>,
      guard.rootOptions,
    )

    expect(rafSpy).toHaveBeenCalledTimes(1)
    const fixtures = Array.from(container.querySelectorAll<HTMLElement>('[data-slide-fixture]'))
    expect(fixtures).toHaveLength(2)
    const tables = fixtures.map((el) => el.querySelector<HTMLTableElement>('table')!)
    stubWideGeometry(fixtures[0]!, tables[0]!, 45)
    stubWideGeometry(fixtures[1]!, tables[1]!, 90)

    act(() => {
      rafQueue.shift()!(16)
    })

    for (const [i, expectedLeft] of [45, 90].entries()) {
      expect(tables[i]!.style.getPropertyValue('--table-gap')).toBe('24px')
      expect(tables[i]!.style.getPropertyValue('--table-room')).toBe('200px')
      expect(fixtures[i]!.scrollLeft).toBe(expectedLeft)
      expect(fixtures[i]!.dataset.slides).toBe('true')
    }
  })

  it('cancels the shared rAF when the last pending table unmounts before flush', () => {
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame')
    vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(42)
    const { unmount } = render(<SlideFixture id="cancel" />, guard.rootOptions)
    unmount()
    expect(cancelSpy).toHaveBeenCalledWith(42)
  })
})
