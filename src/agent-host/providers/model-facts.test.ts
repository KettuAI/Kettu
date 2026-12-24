import { describe, expect, it } from 'vitest'
import { importedClaudeWindow } from './model-facts'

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
