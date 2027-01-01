import { describe, expect, it } from 'vitest'
import {
  artifactExportPathProblem,
  artifactFileType,
  artifactPathProblem,
  newArtifactPathProblem,
} from './artifact-files'

it.each([
  ['voice.OPUS', 'audio/ogg'],
  ['voice.oga', 'audio/ogg'],
  ['voice.aac', 'audio/aac'],
  ['voice.flac', 'audio/flac'],
  ['voice.weba', 'audio/webm'],
  ['clip.webm', 'video/webm'],
  ['voice.unknown', 'application/octet-stream'],
])('serves the artifact file %s with the correct content type', (name, type) => {
  expect(artifactFileType(`assets/${name}`)).toBe(type)
})

describe('artifact path validation', () => {
  it('keeps artifactPathProblem permissive for legacy stored paths while rejecting them for new writes', () => {
    const legacyBad = [
      'CON.html',
      'nul.txt',
      'assets/PRN.png',
      'COM1/data.json',
      'lpt9',
      'aux .txt',
      'con .html',
      'COM\u00b9.txt',
      'LPT\u00b2/page.html',
      'CONIN$',
      'CONOUT$.html',
      `${'漢'.repeat(100)}.txt`,
      `${'😀'.repeat(100)}.txt`,
    ]
    for (const filePath of legacyBad) {
      expect(artifactPathProblem(filePath), `legacy read ${filePath}`).toBeNull()
      expect(newArtifactPathProblem(filePath), `new write ${filePath}`).not.toBeNull()
    }
  })

  it('enforces the 255 UTF-8 byte boundary per segment and allows short non-ASCII names', () => {
    // 83 * 3 + 4 = 253 bytes (allowed); 84 * 3 + 4 = 256 bytes (rejected).
    const fits = `${'漢'.repeat(83)}.txt`
    const over = `${'漢'.repeat(84)}.txt`
    const exact255 = `${'漢'.repeat(83)}ab.txt`
    expect(new TextEncoder().encode(exact255).byteLength).toBe(255)
    expect(newArtifactPathProblem(fits)).toBeNull()
    expect(newArtifactPathProblem(exact255)).toBeNull()
    expect(newArtifactPathProblem(over)).toContain('255 UTF-8 bytes')
    expect(newArtifactPathProblem('说明.txt')).toBeNull()
    expect(newArtifactPathProblem('assets/console.html')).toBeNull()
    expect(newArtifactPathProblem('Con artist.html')).toBeNull()
  })

  it('checks Windows reserved names on win32 exports while still allowing legacy reserved names on POSIX', () => {
    expect(artifactExportPathProblem('CON.html', 'win32')).toContain('Windows reserved')
    expect(artifactExportPathProblem('COM1/data.json', 'win32')).toContain('Windows reserved')
    expect(artifactExportPathProblem('CON.html', 'linux')).toBeNull()
    expect(artifactExportPathProblem('CON.html', 'darwin')).toBeNull()

    const over = `${'漢'.repeat(100)}.txt`
    expect(artifactExportPathProblem(over, 'win32')).toContain('255 UTF-8 bytes')
    expect(artifactExportPathProblem(over, 'linux')).toContain('255 UTF-8 bytes')
    expect(artifactExportPathProblem(over, 'darwin')).toContain('255 UTF-8 bytes')
  })
})
