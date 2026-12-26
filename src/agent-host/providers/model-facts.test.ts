import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { MODEL_REASONING_LEVELS } from '@shared/providers'
import { importedClaudeWindow } from './model-facts'
import { EFFORTS } from './public-model-data'

describe('importedClaudeWindow', () => {
  const env = { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '4194304' }

  it("leaves out a gateway's largest window for a model public data knows (#10939)", () => {
    expect(importedClaudeWindow(env, 'mistral-vibe/deepseek-v4-1-flash-1017')).toBeNull()
    expect(importedClaudeWindow(env, null)).toBeNull()
  })

  it('takes the size given for a model nobody else knows', () => {
    expect(importedClaudeWindow(env, 'my-private-model')).toBe(4_194_304)
    expect(importedClaudeWindow({}, 'my-private-model')).toBeNull()
  })
})

describe('public-model-data plain Node compatibility', () => {
  it('loads directly in plain Node for tools/usage/update-model-facts.mjs', () => {
    const moduleUrl = new URL('./public-model-data.ts', import.meta.url).href
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const mod = await import(${JSON.stringify(moduleUrl)}); console.log(typeof mod.cutModelData);`,
      ],
      { encoding: 'utf8' },
    ).trim()
    expect(out).toBe('function')
  })

  it('keeps EFFORTS aligned with MODEL_REASONING_LEVELS', () => {
    expect(EFFORTS).toEqual(MODEL_REASONING_LEVELS.filter((level) => level !== 'none'))
  })
})
