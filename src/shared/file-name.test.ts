import { describe, expect, it } from 'vitest'
import { artifactRef } from './artifacts'
import { isWindowsReservedName, safeName } from './file-name'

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

  it('caps length by code points without splitting surrogate pairs or leaving trailing dots/spaces', () => {
    const emojis = '🦊'.repeat(105)
    expect(Array.from(safeName(emojis, 'fallback'))).toHaveLength(100)
    expect(safeName(`${'a'.repeat(99)}.b`, 'fallback')).toBe('a'.repeat(99))
    expect(safeName(`${'a'.repeat(98)}  b`, 'fallback')).toBe('a'.repeat(98))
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
    expect(safeName('con .html', 'fallback')).toBe('fallback')
    expect(safeName('', `${'x'.repeat(110)}:tail`)).toBe('x'.repeat(100))
  })

  it('preserves ordinary names that merely start with reserved device prefixes', () => {
    expect(safeName('console', 'fallback')).toBe('console')
    expect(safeName('null', 'fallback')).toBe('null')
    expect(safeName('Con artist', 'fallback')).toBe('Con artist')
    expect(safeName('Auxiliaries', 'fallback')).toBe('Auxiliaries')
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
})
