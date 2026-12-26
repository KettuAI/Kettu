import { describe, expect, it } from 'vitest'
import { artifactRef } from './artifacts'
import {
  archiveCollisionKey,
  archiveSegmentIssue,
  canonicalPathKey,
  foldCaseFull,
  foldCaseSimple,
  isSegmentTooLong,
  isWindowsReservedName,
  MAX_SAFE_NAME_BYTES,
  safeName,
} from './file-name'

const HOST_A = 'a'.repeat(32)
const HOST_B = 'b'.repeat(32)
const ARTIFACT_ID = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
const WINDOWS_ILLEGAL = /[<>:"/\\|?*\p{Cc}]/u

describe('safeName', () => {
  it('keeps ordinary titles and replaces forbidden characters with dashes', () => {
    expect(safeName('Quarterly Report', 'fallback')).toBe('Quarterly Report')
    expect(safeName('Q1: Sales/Costs <2026>*?"|\\\x00\x1f\x7f', 'fallback')).toBe(
      'Q1- Sales-Costs -2026---------',
    )
    expect(safeName('  ...Draft v1...  ', 'fallback')).toBe('Draft v1')
  })

  it('caps length by UTF-8 bytes without splitting emoji, combining clusters, or extensions', () => {
    const utf8 = (s: string) => new TextEncoder().encode(s).byteLength

    const emojis = '🦊'.repeat(105)
    const safeEmojis = safeName(emojis, 'fallback')
    expect(utf8(safeEmojis)).toBeLessThanOrEqual(180)
    expect(safeEmojis.isWellFormed()).toBe(true)
    expect(safeEmojis).toBe('🦊'.repeat(45))

    const cjk = '漢'.repeat(105)
    const safeCjk = safeName(cjk, 'fallback')
    expect(utf8(safeCjk)).toBeLessThanOrEqual(180)
    expect(safeCjk).toBe('漢'.repeat(60))

    // Combining mark clusters stay intact (never cutting between base 'e' and U+0301).
    const combined = `a${'e\u0301'.repeat(100)}`
    const safeCombined = safeName(combined, 'fallback')
    expect(utf8(safeCombined)).toBeLessThanOrEqual(180)
    expect(safeCombined).toBe(`a${'e\u0301'.repeat(59)}`)

    // Multi-code-point ZWJ emoji clusters stay intact.
    const family = '👨\u200d👩\u200d👧\u200d👦'
    const safeFamily = safeName(family.repeat(20), 'fallback')
    expect(utf8(safeFamily)).toBeLessThanOrEqual(180)
    expect(safeFamily).toBe(family.repeat(7))

    // Preserves file extensions (including .tar.gz) when truncating long stems.
    const longPdf = `${'漢'.repeat(80)}.pdf`
    const safePdf = safeName(longPdf, 'fallback')
    expect(utf8(safePdf)).toBeLessThanOrEqual(180)
    expect(safePdf).toBe(`${'漢'.repeat(58)}.pdf`)

    const longTarGz = `${'漢'.repeat(80)}.tar.gz`
    const safeTarGz = safeName(longTarGz, 'fallback')
    expect(utf8(safeTarGz)).toBeLessThanOrEqual(180)
    expect(safeTarGz).toBe(`${'漢'.repeat(57)}.tar.gz`)

    // Strips trailing dots and spaces exposed by truncation.
    expect(safeName(`${'a'.repeat(179)}. b`, 'fallback')).toBe('a'.repeat(179))
    expect(safeName(`${'a'.repeat(178)}  b`, 'fallback')).toBe('a'.repeat(178))
  })

  it('sanitizes remote artifact ref fallbacks for untitled or punctuation-only titles without cross-host collisions', () => {
    const refA = artifactRef(HOST_A, ARTIFACT_ID)
    const refB = artifactRef(HOST_B, ARTIFACT_ID)

    for (const title of ['', '   ', '...', ' . . ', 'CON', 'nul.txt', 'COM1', 'LPT9.html']) {
      const nameA = safeName(title, refA)
      const nameB = safeName(title, refB)
      expect(nameA).not.toMatch(WINDOWS_ILLEGAL)
      expect(nameB).not.toMatch(WINDOWS_ILLEGAL)
      expect(nameA).not.toContain(':')
      expect(nameB).not.toContain(':')
      expect(nameA).not.toBe(nameB)
      expect(nameA).toBe(`${HOST_A}-${ARTIFACT_ID}`)
      expect(nameB).toBe(`${HOST_B}-${ARTIFACT_ID}`)
    }
  })

  it('sanitizes arbitrary unsafe fallbacks and never returns an empty or Windows-reserved name', () => {
    expect(safeName('', '../evil:stream*?.txt ')).toBe('-evil-stream--.txt')
    expect(safeName('', '   ...   ')).toBe('file')
    expect(safeName('', '')).toBe('file')
    expect(safeName('CON', 'PRN')).toBe('file')
    expect(safeName('AUX .txt', 'NUL.md')).toBe('file')
    expect(safeName('COM\u00b9.txt', 'LPT\u00b3')).toBe('file')
    expect(safeName('CONIN$', 'CONOUT$.html')).toBe('file')
    expect(safeName('CLOCK$', 'clock$ .md')).toBe('file')
    expect(safeName('con .html', 'fallback')).toBe('fallback')
    expect(safeName('CON   x.txt', 'fallback', 10)).toBe('fallback')
    expect(safeName('', `${'x'.repeat(190)}:tail`)).toBe('x'.repeat(MAX_SAFE_NAME_BYTES))
  })

  it('preserves ordinary names that merely start with reserved device prefixes', () => {
    expect(safeName('console', 'fallback')).toBe('console')
    expect(safeName('null', 'fallback')).toBe('null')
    expect(safeName('Con artist', 'fallback')).toBe('Con artist')
    expect(safeName('Auxiliaries', 'fallback')).toBe('Auxiliaries')
  })

  it('strips bidirectional and zero-width format characters while preserving ZWNJ and ZWJ', () => {
    const invisible =
      '\u061c\u200b\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2060\u2066\u2067\u2068\u2069\ufeff'

    expect(safeName(`report${invisible}name.txt`, 'fallback')).toBe('reportname.txt')
    expect(safeName('report\u202efdp.exe', 'fallback')).toBe('reportfdp.exe')
    expect(safeName('\ufeff\u200bQuarterly\u2060 Report\u200e', 'fallback')).toBe(
      'Quarterly Report',
    )

    // Keeps U+200C (ZWNJ) for scripts like Persian/Hindi and U+200D (ZWJ) for emoji sequences.
    expect(safeName('می\u200cخواهم', 'fallback')).toBe('می\u200cخواهم')
    expect(safeName('👨\u200d👩\u200d👧\u200d👦 team', 'fallback')).toBe(
      '👨\u200d👩\u200d👧\u200d👦 team',
    )

    // Empty and Windows reserved checks run after removing invisible characters.
    expect(safeName(invisible, 'fallback')).toBe('fallback')
    expect(safeName(`\u200b . ${invisible} . \ufeff`, 'fallback')).toBe('fallback')
    expect(safeName('C\u200bON.txt', 'fallback')).toBe('fallback')
    expect(safeName('\u202eNUL', 'fallback')).toBe('fallback')
    expect(safeName('\ufeffCOM1 .md', 'fallback')).toBe('fallback')
    expect(safeName('', `${invisible}CON`)).toBe('file')
  })

  it('matches Windows reserved device names including superscripts, console devices, and trailing spaces', () => {
    for (const reserved of [
      'CON',
      'con.html',
      'nul.txt',
      'PRN',
      'aux .txt',
      'con .html',
      'CON ',
      'COM1',
      'lpt9',
      'COM\u00b9',
      'COM\u00b2.txt',
      'COM\u00b3 .html',
      'LPT\u00b9',
      'LPT\u00b2.dat',
      'LPT\u00b3 ',
      'CONIN$',
      'conin$.txt',
      'CONOUT$',
      'CONOUT$ .log',
      'CONOUT$ ',
      'CLOCK$',
      'clock$.txt',
    ]) {
      expect(isWindowsReservedName(reserved), reserved).toBe(true)
    }
    for (const allowed of [
      'console',
      'null.txt',
      'Con artist',
      'Con artist.txt',
      'Auxiliaries',
      'COM0',
      'COM10',
      'LPT0',
      'CONIN',
      'CONIN$extra',
    ]) {
      expect(isWindowsReservedName(allowed), allowed).toBe(false)
    }
  })

  it('folds case per platform and computes archive segment/collision rules', () => {
    // Full folding (macOS APFS) folds multi-character expansions; simple 1-to-1 folding (NTFS) does not.
    expect(foldCaseFull('stra\u00dfe.txt')).toBe(foldCaseFull('strasse.txt'))
    expect(foldCaseFull('\ufb00.txt')).toBe(foldCaseFull('ff.txt'))
    expect(foldCaseFull('\u0130.txt')).toBe(foldCaseFull('i\u0307.txt'))
    expect(foldCaseSimple('stra\u00dfe.txt')).not.toBe(foldCaseSimple('strasse.txt'))
    expect(foldCaseSimple('\ufb00.txt')).not.toBe(foldCaseSimple('ff.txt'))
    expect(foldCaseSimple('\u0130.txt')).not.toBe(foldCaseSimple('i\u0307.txt'))

    // Both modes still fold 1-to-1 case pairs and NFC/NFD equivalents, keeping dotless i distinct.
    for (const fold of [foldCaseFull, foldCaseSimple]) {
      expect(fold('caf\u00e9.txt')).toBe(fold('Cafe\u0301.txt'))
      expect(fold('\u1e9e.txt')).toBe(fold('\u00df.txt'))
      expect(fold('\u017f.txt')).toBe(fold('S.txt'))
      expect(fold('\u03c2.txt')).toBe(fold('\u03c3.txt'))
      expect(fold('\u212a.txt')).toBe(fold('k.txt'))
      expect(fold('\u00b5.txt')).toBe(fold('\u03bc.txt'))
      expect(fold('\u0131.txt')).not.toBe(fold('I.txt'))
    }

    expect(canonicalPathKey('A.txt', 'linux')).not.toBe(canonicalPathKey('a.txt', 'linux'))
    expect(canonicalPathKey('stra\u00dfe.txt', 'darwin')).toBe(
      canonicalPathKey('strasse.txt', 'darwin'),
    )
    expect(canonicalPathKey('stra\u00dfe.txt', 'win32')).not.toBe(
      canonicalPathKey('strasse.txt', 'win32'),
    )

    // Archive collision key keeps case distinct on Linux while still catching NFC/NFD and trailing dots/spaces.
    expect(archiveCollisionKey('Bin/agent', 'linux')).not.toBe(
      archiveCollisionKey('bin/agent', 'linux'),
    )
    expect(archiveCollisionKey('Bin/agent', 'darwin')).toBe(
      archiveCollisionKey('bin/agent', 'darwin'),
    )
    expect(archiveCollisionKey('Bin/agent', 'win32')).toBe(
      archiveCollisionKey('bin/agent', 'win32'),
    )
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      expect(archiveCollisionKey('caf\u00e9.txt', platform)).toBe(
        archiveCollisionKey('cafe\u0301.txt', platform),
      )
      expect(archiveCollisionKey('foo.', platform)).toBe(archiveCollisionKey('foo', platform))
      expect(archiveCollisionKey('bar ', platform)).toBe(archiveCollisionKey('bar', platform))
      expect(archiveSegmentIssue('foo:bar.txt', platform)).toBe('colon')
      expect(archiveSegmentIssue(`${'\u6f22'.repeat(100)}.txt`, platform)).toBe('tooLong')
    }
    expect(archiveSegmentIssue('CON.txt', 'win32')).toBe('windowsReserved')
    expect(archiveSegmentIssue('CON.txt', 'linux')).toBeNull()
    expect(isSegmentTooLong('\u6f22'.repeat(86), 'linux')).toBe(true)
    expect(isSegmentTooLong('\u6f22'.repeat(86), 'darwin')).toBe(false)
    expect(isSegmentTooLong('\u6f22'.repeat(86), 'win32')).toBe(false)
  })
})
