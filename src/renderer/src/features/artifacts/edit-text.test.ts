import { afterEach, describe, expect, it, vi } from 'vitest'
import { SNIPPET_CHARS } from '@shared/artifact-runtime/page-messages'
import {
  decodeHtmlEntities,
  expectedDomText,
  isDomTextMismatch,
  normalizeHtmlNewlines,
} from './edit-text'

describe('edit-text', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('normalizes CRLF and CR line endings to LF', () => {
    expect(normalizeHtmlNewlines('a\r\nb\rc\nd')).toBe('a\nb\nc\nd')
  })

  it('matches static HTML text including empty spans, entities, CRLF, and pre leading newlines', () => {
    expect(
      isDomTextMismatch({
        domText: { head: '', length: 0 },
        rawInnerHtml: '',
        tag: 'span',
        loadedVersion: 2,
        sourceVersion: 2,
        frameVersion: 2,
        selectionVersion: 2,
      }),
    ).toBe(false)

    expect(
      isDomTextMismatch({
        domText: { head: 'A & B\nC\u00a0D', length: 9 },
        rawInnerHtml: 'A &amp; B\r\nC&nbsp;D',
        tag: 'span',
        loadedVersion: 1,
        sourceVersion: 1,
        frameVersion: 1,
        selectionVersion: 1,
      }),
    ).toBe(false)

    expect(
      isDomTextMismatch({
        domText: { head: 'line 1\nline 2', length: 13 },
        rawInnerHtml: '\r\nline 1\r\nline 2',
        tag: 'pre',
        loadedVersion: 1,
        sourceVersion: 1,
        frameVersion: 1,
        selectionVersion: 1,
      }),
    ).toBe(false)

    // Leading newline is preserved on normal elements like span.
    expect(
      isDomTextMismatch({
        domText: { head: '\n  Hello\n', length: 9 },
        rawInnerHtml: '\n  Hello\n',
        tag: 'span',
        loadedVersion: 1,
        sourceVersion: 1,
        frameVersion: 1,
        selectionVersion: 1,
      }),
    ).toBe(false)
  })

  it('detects script-populated or script-restored text mismatches against static HTML', () => {
    // Empty placeholder in HTML filled by script at runtime (including fallback after deletion).
    expect(
      isDomTextMismatch({
        domText: { head: 'Total share (incl. cache)', length: 25 },
        rawInnerHtml: '',
        tag: 'span',
        loadedVersion: 2,
        sourceVersion: 2,
        frameVersion: 2,
        selectionVersion: 2,
      }),
    ).toBe(true)

    // Static placeholder overwritten with different text of the same length.
    expect(
      isDomTextMismatch({
        domText: { head: '99.4%', length: 5 },
        rawInnerHtml: '00.0%',
        tag: 'span',
        loadedVersion: 1,
        sourceVersion: 1,
        frameVersion: 1,
        selectionVersion: 1,
      }),
    ).toBe(true)

    // Long text matching both head and full length is not a mismatch.
    const longText = 'x'.repeat(SNIPPET_CHARS + 40)
    expect(
      isDomTextMismatch({
        domText: { head: longText.slice(0, SNIPPET_CHARS), length: longText.length },
        rawInnerHtml: longText,
        tag: 'p',
        loadedVersion: 3,
        sourceVersion: 3,
        frameVersion: 3,
        selectionVersion: 3,
      }),
    ).toBe(false)

    // Long text with different length is detected even if the head matches.
    expect(
      isDomTextMismatch({
        domText: { head: longText.slice(0, SNIPPET_CHARS), length: longText.length + 1 },
        rawInnerHtml: longText,
        tag: 'p',
        loadedVersion: 3,
        sourceVersion: 3,
        frameVersion: 3,
        selectionVersion: 3,
      }),
    ).toBe(true)
  })

  it('waits until source and frame selection belong to the same version', () => {
    // Source still at v1 while viewer moved to v2.
    expect(
      isDomTextMismatch({
        domText: { head: '', length: 0 },
        rawInnerHtml: 'Old text',
        tag: 'span',
        loadedVersion: 1,
        sourceVersion: 2,
        frameVersion: 2,
        selectionVersion: 2,
      }),
    ).toBe(false)

    // Frame still showing v1 while source already loaded v2.
    expect(
      isDomTextMismatch({
        domText: { head: 'Old text', length: 8 },
        rawInnerHtml: '',
        tag: 'span',
        loadedVersion: 2,
        sourceVersion: 2,
        frameVersion: 2,
        selectionVersion: 1,
      }),
    ).toBe(false)

    // Unchanged canvas frame kept at v1 while artifact head is v2 still validates accurately.
    expect(
      isDomTextMismatch({
        domText: { head: 'Scripted', length: 8 },
        rawInnerHtml: '',
        tag: 'span',
        loadedVersion: 2,
        sourceVersion: 2,
        frameVersion: 1,
        selectionVersion: 1,
      }),
    ).toBe(true)
  })

  it('uses browser textarea entity decoding when document is present without losing leading newlines', () => {
    const fakeTextarea = {
      value: '',
      set innerHTML(html: string) {
        this.value = html.replace(/&mdash;/g, '\u2014').replace(/&lt;/g, '<')
      },
    }
    vi.stubGlobal('document', {
      createElement: () => fakeTextarea,
    })

    expect(decodeHtmlEntities('\nA &mdash; B')).toBe('\nA \u2014 B')
    expect(expectedDomText('\nA &mdash; B', 'pre')).toBe('A \u2014 B')
  })
})
