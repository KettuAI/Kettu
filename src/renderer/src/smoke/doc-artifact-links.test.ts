import { describe, expect, it } from 'vitest'
import { DocumentCodec } from '@renderer/viewers/document/markdown-doc'

const codec = new DocumentCodec()
const ARTIFACT_ID = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'

function renderedLinkHref(href: string): string | undefined {
  const linkMark = codec.schema.marks.link!
  const spec = linkMark.spec.toDOM!(linkMark.create({ href }), true) as [
    string,
    Record<string, unknown>,
    ...unknown[],
  ]
  return typeof spec[1]?.href === 'string' ? spec[1].href : undefined
}

describe('document link URI allowlist (#11028)', () => {
  it('preserves valid kettu://artifact/... hrefs when rendering and round-tripping markdown', () => {
    const links = [
      `kettu://artifact/${ARTIFACT_ID}`,
      `kettu://artifact/${ARTIFACT_ID}/frame/frame-a1`,
      `kettu://artifact/${ARTIFACT_ID}/page/flow-1`,
      `kettu://artifact/${ARTIFACT_ID}/section/overview`,
      `kettu://artifact/${ARTIFACT_ID}/slide/2-summary`,
    ]
    for (const href of links) {
      expect(renderedLinkHref(href)).toBe(href)
    }

    const md = `See [Hero Card](kettu://artifact/${ARTIFACT_ID}/frame/frame-a1) for details.\n`
    const read = codec.read(md)
    const doc = codec.schema.nodeFromJSON(read.content)
    const foundHrefs: string[] = []
    doc.descendants((node) => {
      for (const mark of node.marks) {
        if (mark.type.name === 'link') {
          foundHrefs.push(renderedLinkHref(String(mark.attrs.href ?? '')) ?? '')
        }
      }
    })
    expect(foundHrefs).toEqual([`kettu://artifact/${ARTIFACT_ID}/frame/frame-a1`])
  })

  it('still allows http(s) links and blocks non-artifact kettu:// or javascript: URIs', () => {
    expect(renderedLinkHref('https://example.com/docs')).toBe('https://example.com/docs')
    expect(renderedLinkHref('kettu://session/sess-1')).toBe('')
    expect(renderedLinkHref('kettu://provider/import?preset=test')).toBe('')
    expect(renderedLinkHref('kettu://artifact/not-a-valid-id')).toBe('')
    expect(renderedLinkHref(`kettu://artifact/${ARTIFACT_ID}/file/../secret.html`)).toBe('')
    expect(renderedLinkHref('javascript:alert(1)')).toBe('')
  })
})
