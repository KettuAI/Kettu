import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

interface ParsedStrings {
  entries: Map<string, string>
  duplicates: string[]
}

/**
 * Parses an Apple UTF-8 `.strings` property list (`"KEY" = "VALUE";`, optional comments),
 * rejecting malformed statements so broken localization files cannot ship.
 */
function parseAppleStrings(content: string): ParsedStrings {
  const entries = new Map<string, string>()
  const duplicates: string[] = []
  let i = 0
  const len = content.length

  const skipSpaceAndComments = (): void => {
    while (i < len) {
      const ch = content[i]!
      if (/\s/.test(ch)) {
        i++
        continue
      }
      if (ch === '/' && content[i + 1] === '/') {
        i += 2
        while (i < len && content[i] !== '\n') i++
        continue
      }
      if (ch === '/' && content[i + 1] === '*') {
        const end = content.indexOf('*/', i + 2)
        if (end < 0) throw new Error('Unterminated block comment in .strings file')
        i = end + 2
        continue
      }
      break
    }
  }

  const readQuoted = (): string => {
    if (content[i] !== '"') {
      throw new Error(`Expected '"' at offset ${i} in .strings file`)
    }
    i++
    let out = ''
    while (i < len) {
      const ch = content[i]!
      if (ch === '"') {
        i++
        return out
      }
      if (ch === '\\') {
        i++
        const next = content[i]
        if (next === undefined) throw new Error('Unterminated escape in .strings file')
        if (next === 'n') out += '\n'
        else if (next === 'r') out += '\r'
        else if (next === 't') out += '\t'
        else out += next
        i++
        continue
      }
      if (ch === '\n' || ch === '\r') {
        throw new Error(`Unescaped newline inside string literal at offset ${i}`)
      }
      out += ch
      i++
    }
    throw new Error('Unterminated string literal in .strings file')
  }

  while (true) {
    skipSpaceAndComments()
    if (i >= len) break
    const key = readQuoted()
    skipSpaceAndComments()
    if (content[i] !== '=') {
      throw new Error(`Expected '=' after key "${key}" at offset ${i}`)
    }
    i++
    skipSpaceAndComments()
    const value = readQuoted()
    skipSpaceAndComments()
    if (content[i] !== ';') {
      throw new Error(`Expected ';' after value for "${key}" at offset ${i}`)
    }
    i++
    if (entries.has(key)) duplicates.push(key)
    entries.set(key, value)
  }

  return { entries, duplicates }
}

interface MacExtraResource {
  from?: string
  to?: string
}

interface ElectronBuilderConfig {
  mac?: {
    extendInfo?: Record<string, unknown>
    extraResources?: Array<string | MacExtraResource>
  }
}

function loadBuilderConfig(): ElectronBuilderConfig {
  const raw = readFileSync(resolve(REPO_ROOT, 'electron-builder.yml'), 'utf8')
  return parseYaml(raw) as ElectronBuilderConfig
}

describe('macOS InfoPlist localization and permission descriptions (#11171, #11271)', () => {
  it('declares NSLocalNetworkUsageDescription and bundle localizations in electron-builder.yml', () => {
    const config = loadBuilderConfig()
    const extendInfo = config.mac?.extendInfo ?? {}

    expect(typeof extendInfo['NSLocalNetworkUsageDescription']).toBe('string')
    expect((extendInfo['NSLocalNetworkUsageDescription'] as string).trim().length).toBeGreaterThan(
      0,
    )
    expect(extendInfo['CFBundleDevelopmentRegion']).toBe('en')
    expect(extendInfo['CFBundleLocalizations']).toEqual(
      expect.arrayContaining(['en', 'zh-Hans', 'zh_CN']),
    )

    const resources = (config.mac?.extraResources ?? []).filter(
      (entry): entry is MacExtraResource => typeof entry === 'object' && entry !== null,
    )
    expect(resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from: 'build/locales/en.lproj/InfoPlist.strings',
          to: 'en.lproj/InfoPlist.strings',
        }),
        expect.objectContaining({
          from: 'build/locales/zh-Hans.lproj/InfoPlist.strings',
          to: 'zh-Hans.lproj/InfoPlist.strings',
        }),
        expect.objectContaining({
          from: 'build/locales/zh-Hans.lproj/InfoPlist.strings',
          to: 'zh_CN.lproj/InfoPlist.strings',
        }),
      ]),
    )
  })

  it('keeps English and Simplified Chinese InfoPlist.strings keys in lockstep with extendInfo', () => {
    const config = loadBuilderConfig()
    const extendInfo = config.mac?.extendInfo ?? {}
    const plistUsageEntries = Object.entries(extendInfo).filter(([key]) =>
      /^NS.+UsageDescription$/.test(key),
    )
    const plistKeys = plistUsageEntries.map(([key]) => key).sort()

    expect(plistKeys).toContain('NSLocalNetworkUsageDescription')
    expect(plistKeys.length).toBeGreaterThanOrEqual(9)

    const en = parseAppleStrings(
      readFileSync(resolve(REPO_ROOT, 'build/locales/en.lproj/InfoPlist.strings'), 'utf8'),
    )
    const zhHans = parseAppleStrings(
      readFileSync(resolve(REPO_ROOT, 'build/locales/zh-Hans.lproj/InfoPlist.strings'), 'utf8'),
    )

    expect(en.duplicates).toEqual([])
    expect(zhHans.duplicates).toEqual([])

    const enKeys = [...en.entries.keys()].sort()
    const zhKeys = [...zhHans.entries.keys()].sort()

    expect(enKeys).toEqual(plistKeys)
    expect(zhKeys).toEqual(plistKeys)

    for (const [key, plistValue] of plistUsageEntries) {
      expect(en.entries.get(key)).toBe(plistValue)
      const zhValue = zhHans.entries.get(key) ?? ''
      expect(zhValue.trim().length).toBeGreaterThan(0)
      expect(zhValue).toMatch(/[\u4e00-\u9fff]/)
    }

    // Camera and microphone prompts explain both USB iPhone/iPad mirroring and agent/terminal commands.
    for (const key of ['NSCameraUsageDescription', 'NSMicrophoneUsageDescription'] as const) {
      const enText = en.entries.get(key) ?? ''
      expect(enText).toMatch(/iPhone/i)
      expect(enText).toMatch(/iPad/i)
      expect(enText).toMatch(/agent|terminal/i)

      const zhText = zhHans.entries.get(key) ?? ''
      expect(zhText).toMatch(/iPhone/)
      expect(zhText).toMatch(/iPad/)
      expect(zhText).toMatch(/智能体|终端/)
    }
  })
})
