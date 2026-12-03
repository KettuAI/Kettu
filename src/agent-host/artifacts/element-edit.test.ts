import { describe, expect, it } from 'vitest'
import { markSources, startTagAt, textContentRange } from '@shared/artifact-source'
import { EditError, editElement } from './element-edit'

describe('editElement', () => {
  it('deletes span text to empty string and preserves the element offset', () => {
    const html = '<!doctype html><html><body><span class="note">Original copy</span></body></html>'
    const offset = html.indexOf('<span')

    const edited = editElement(html, offset, { style: null, text: '' })

    expect(edited).toBe('<!doctype html><html><body><span class="note"></span></body></html>')
    const tag = startTagAt(edited, offset)
    expect(tag?.name).toBe('span')
    const range = textContentRange(edited, tag!)
    expect(range).not.toBeNull()
    expect(edited.slice(range!.start, range!.end)).toBe('')
  })

  it('keeps offsets aligned with UTF-8 BOM and non-ASCII text', () => {
    const html =
      '\uFEFF<!doctype html><html><body><span id="caliber">Sample \u4e2d\u6587</span></body></html>'
    const offset = html.indexOf('<span')
    const marked = markSources(html, 'mark1234')
    expect(marked).toContain(`data-kettu-src="mark1234:${offset}"`)

    const cleared = editElement(html, offset, { style: null, text: '' })
    expect(cleared).toBe(
      '\uFEFF<!doctype html><html><body><span id="caliber"></span></body></html>',
    )

    const updated = editElement(cleared, offset, {
      style: { color: '#112233' },
      text: 'Updated <tag> & copy',
    })
    expect(updated).toBe(
      '\uFEFF<!doctype html><html><body><span style="color: #112233" id="caliber">Updated &lt;tag&gt; &amp; copy</span></body></html>',
    )
  })

  it('refuses missing start tags and elements with child elements', () => {
    const html = '<div><span>Nested</span></div>'
    expect(() => editElement(html, 0, { style: null, text: '' })).toThrow(EditError)
    expect(() => editElement(html, 999, { style: null, text: 'x' })).toThrow(EditError)
  })
})
