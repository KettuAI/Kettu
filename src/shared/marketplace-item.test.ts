import { describe, expect, it } from 'vitest'
import {
  classifyMcpSignIn,
  cleanItemCopy,
  curatedMcpPromptKey,
  describeAgentSelection,
  extractHelpLink,
  firstCompleteSentence,
  formatCountdown,
  formatServiceInputLabel,
  isAgentCardPicked,
  stripUrlScheme,
  toggleAgentCardChoice,
} from './marketplace-item'

describe('cleanItemCopy and firstCompleteSentence', () => {
  it('strips trailing ellipses paragraph-by-paragraph without collapsing breaks', () => {
    expect(
      cleanItemCopy('First paragraph stays intact.\n\nSecond paragraph ends cleanly without...'),
    ).toBe('First paragraph stays intact.\n\nSecond paragraph ends cleanly')
  })

  it('returns null for empty or whitespace text', () => {
    expect(cleanItemCopy('')).toBeNull()
    expect(cleanItemCopy('   \n  ')).toBeNull()
    expect(cleanItemCopy(null)).toBeNull()
  })

  it('extracts a complete first sentence across wrapped lines without cutting mid-phrase', () => {
    expect(
      firstCompleteSentence(
        'Turn every example in the approved spec into a test, in the project’s test style and\nconventions. Run the suite and check they fail.',
      ),
    ).toBe(
      'Turn every example in the approved spec into a test, in the project’s test style and conventions.',
    )
    expect(firstCompleteSentence('先写行为规格并等待确认。\n然后生成失败的测试。')).toBe(
      '先写行为规格并等待确认。',
    )
  })
})

describe('formatServiceInputLabel', () => {
  it('turns screaming-snake-case env and header names into service-named labels', () => {
    expect(formatServiceInputLabel('Context7', { name: 'CONTEXT7_API_KEY', secret: true })).toBe(
      'Context7 API key',
    )
    expect(
      formatServiceInputLabel('Supabase', { name: 'SUPABASE_ACCESS_TOKEN', secret: true }),
    ).toBe('Supabase access token')
    expect(formatServiceInputLabel('Context7', { name: 'Authorization', secret: true })).toBe(
      'Context7 API key',
    )
    expect(formatServiceInputLabel('Linear', { name: 'X-API-Key', secret: true })).toBe(
      'Linear API key',
    )
    expect(formatServiceInputLabel('ClickHouse', { name: 'CLICKHOUSE_HOST', secret: false })).toBe(
      'ClickHouse host',
    )
    expect(
      formatServiceInputLabel('ClickHouse', { name: 'CLICKHOUSE_PASSWORD', secret: true }),
    ).toBe('ClickHouse password')
  })

  it('respects explicit titles while avoiding duplicate service prefixes', () => {
    expect(formatServiceInputLabel('Stripe', { name: 'KEY', title: 'API key', secret: true })).toBe(
      'Stripe API key',
    )
    expect(
      formatServiceInputLabel('Stripe', { name: 'KEY', title: 'Stripe secret key', secret: true }),
    ).toBe('Stripe secret key')
  })
})

describe('extractHelpLink', () => {
  it('prefers an inline https URL from description and strips trailing punctuation', () => {
    expect(
      extractHelpLink(
        'Create a token at https://supabase.com/dashboard/account/tokens.',
        'https://supabase.com',
      ),
    ).toEqual({
      url: 'https://supabase.com/dashboard/account/tokens',
      host: 'supabase.com',
    })
  })

  it('falls back to server website when description has no link', () => {
    expect(
      extractHelpLink('Works without a key at a lower rate limit.', 'https://www.context7.com'),
    ).toEqual({
      url: 'https://www.context7.com',
      host: 'context7.com',
    })
    expect(extractHelpLink(undefined, null)).toBeNull()
  })
})

describe('agent card selection helpers', () => {
  const eligible = [
    { id: 'claude-code' as const, name: 'Claude Code' },
    { id: 'codex' as const, name: 'Codex' },
    { id: 'antigravity' as const, name: 'Antigravity' },
  ]
  const ids = eligible.map((a) => a.id)

  it('unpicks one agent from all, never drops to zero, and collapses back to all', () => {
    const afterUnpick = toggleAgentCardChoice('all', 'antigravity', ids)
    expect(afterUnpick).toEqual(['claude-code', 'codex'])

    const downToOne = toggleAgentCardChoice(afterUnpick, 'codex', ids)
    expect(downToOne).toEqual(['claude-code'])

    // Unpicking the last selected agent keeps it selected.
    expect(toggleAgentCardChoice(downToOne, 'claude-code', ids)).toEqual(['claude-code'])

    // Re-picking all remaining agents collapses back to 'all'.
    const backToTwo = toggleAgentCardChoice(downToOne, 'codex', ids)
    expect(backToTwo).toEqual(['claude-code', 'codex'])
    expect(toggleAgentCardChoice(backToTwo, 'antigravity', ids)).toBe('all')
  })

  it('reports picked state and summary accurately', () => {
    expect(isAgentCardPicked('all', 'codex', ids)).toBe(true)
    expect(isAgentCardPicked(['claude-code'], 'codex', ids)).toBe(false)

    expect(describeAgentSelection('all', eligible)).toEqual({
      allSelected: true,
      pickedCount: 3,
      totalCount: 3,
      excludedNames: [],
    })
    expect(describeAgentSelection(['claude-code', 'codex'], eligible)).toEqual({
      allSelected: false,
      pickedCount: 2,
      totalCount: 3,
      excludedNames: ['Antigravity'],
    })
  })
})

describe('formatCountdown and stripUrlScheme', () => {
  it('formats remaining milliseconds as M:SS', () => {
    expect(formatCountdown(872_000)).toBe('14:32')
    expect(formatCountdown(5_000)).toBe('0:05')
    expect(formatCountdown(0)).toBe('0:00')
    expect(formatCountdown(-500)).toBe('0:00')
  })

  it('strips scheme, www, and trailing slash', () => {
    expect(stripUrlScheme('https://github.com/login/device/')).toBe('github.com/login/device')
    expect(stripUrlScheme('https://www.context7.com/')).toBe('context7.com')
  })
})

describe('classifyMcpSignIn and curatedMcpPromptKey', () => {
  it('classifies device oauth, browser oauth, required key, optional key, values, and none', () => {
    expect(
      classifyMcpSignIn({
        type: 'http',
        transport: 'streamable-http',
        url: 'https://api.githubcopilot.com/mcp/',
        headers: [],
        oauth: { flow: 'device' },
      }),
    ).toBe('device')

    expect(
      classifyMcpSignIn({
        type: 'http',
        transport: 'streamable-http',
        url: 'https://mcp.linear.app/mcp',
        headers: [],
        oauth: { flow: 'browser' },
      }),
    ).toBe('browser')

    expect(
      classifyMcpSignIn({
        type: 'http',
        transport: 'streamable-http',
        url: 'https://mcp.context7.com/mcp',
        headers: [{ name: 'CONTEXT7_API_KEY', input: true, secret: true, required: false }],
      }),
    ).toBe('key-optional')

    expect(
      classifyMcpSignIn({
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@supabase/mcp-server-supabase'],
        env: [{ name: 'SUPABASE_ACCESS_TOKEN', input: true, secret: true, required: true }],
      }),
    ).toBe('key-required')

    expect(
      classifyMcpSignIn({
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'demo'],
        env: [{ name: 'WORKSPACE_DIR', input: true, secret: false, required: true }],
      }),
    ).toBe('values')

    expect(
      classifyMcpSignIn({
        type: 'http',
        transport: 'streamable-http',
        url: 'http://127.0.0.1:3845/mcp',
        headers: [],
      }),
    ).toBe('none')
  })

  it('resolves curated prompt bundle keys', () => {
    expect(curatedMcpPromptKey('io.github.github/github-mcp-server')).toBe('github')
    expect(curatedMcpPromptKey('unknown/server')).toBeNull()
  })
})
