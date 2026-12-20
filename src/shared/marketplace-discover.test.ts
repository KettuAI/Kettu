import { describe, expect, it } from 'vitest'
import {
  formatCatalogPublisher,
  inferMcpCategory,
  inferSkillScenario,
  scoreSearchCandidate,
  splitHighlightSegments,
  summarizeListDescription,
} from './marketplace-discover'

describe('formatCatalogPublisher', () => {
  it('maps raw registry publisher tokens and domains to human display names', () => {
    expect(formatCatalogPublisher('getsentry')).toBe('Sentry')
    expect(formatCatalogPublisher('github')).toBe('GitHub')
    expect(formatCatalogPublisher('microsoft')).toBe('Microsoft')
    expect(formatCatalogPublisher('ChromeDevTools')).toBe('Google')
    expect(formatCatalogPublisher('linear.app')).toBe('Linear')
    expect(formatCatalogPublisher('www.notion.so')).toBe('Notion')
    expect(formatCatalogPublisher('stripe.com')).toBe('Stripe')
    expect(formatCatalogPublisher('upstash')).toBe('Upstash')
    expect(formatCatalogPublisher('klingai-dev')).toBe('Kling AI')
    expect(formatCatalogPublisher('kling.ai')).toBe('Kling AI')
    expect(formatCatalogPublisher('klingai.com')).toBe('Kling AI')
  })

  it('falls back to github owner from server id when publisher is blank', () => {
    expect(formatCatalogPublisher('', 'io.github.getsentry/sentry-mcp')).toBe('Sentry')
    expect(formatCatalogPublisher('', 'io.github.klingai-dev/kling-ai')).toBe('Kling AI')
    expect(formatCatalogPublisher('', 'io.github.acme/custom-mcp')).toBe('acme')
  })

  it('preserves unknown publisher names verbatim', () => {
    expect(formatCatalogPublisher('Acme Labs')).toBe('Acme Labs')
  })
})

describe('inferMcpCategory', () => {
  it('classifies MCP servers into the five kind-page use categories', () => {
    expect(
      inferMcpCategory({
        id: 'io.github.github/github-mcp-server',
        title: 'GitHub',
        sectionId: 'development',
      }),
    ).toBe('development')
    expect(
      inferMcpCategory({
        id: 'com.figma.mcp/mcp',
        title: 'Figma MCP Server',
        sectionId: 'design',
      }),
    ).toBe('design')
    expect(
      inferMcpCategory({
        id: 'com.supabase/mcp',
        title: 'Supabase',
        sectionId: 'data',
      }),
    ).toBe('data')
    expect(
      inferMcpCategory({
        id: 'com.notion/mcp',
        title: 'Notion',
        sectionId: 'productivity',
      }),
    ).toBe('productivity')
    expect(
      inferMcpCategory({
        id: 'com.slack/mcp',
        title: 'Slack alerts',
        description: 'Send channel notifications and bot alerts',
      }),
    ).toBe('bots')
  })
})

describe('inferSkillScenario', () => {
  it('classifies skills across the six Discover scenarios', () => {
    expect(inferSkillScenario({ name: 'pdf', category: 'documents' })).toBe('docs')
    expect(inferSkillScenario({ name: 'brand-guidelines', description: 'Brand guide' })).toBe(
      'docs',
    )
    expect(inferSkillScenario({ name: 'frontend-design', category: 'design' })).toBe('frontend')
    expect(inferSkillScenario({ name: 'cf-cli', description: 'Cloudflare Workers CLI' })).toBe(
      'backend',
    )
    expect(inferSkillScenario({ name: 'swiftui-layouts', description: 'iOS SwiftUI guide' })).toBe(
      'mobile',
    )
    expect(
      inferSkillScenario({ name: 'codeql-audit', description: 'Security vulnerability scan' }),
    ).toBe('security')
    expect(inferSkillScenario({ name: 'webapp-testing', category: 'development' })).toBe('dev')
  })
})

describe('scoreSearchCandidate', () => {
  it('ranks exact and prefix title matches ahead of description-only matches', () => {
    const githubMcp = scoreSearchCandidate(
      {
        title: 'GitHub',
        slug: 'io.github.github/github-mcp-server',
        publisher: 'GitHub',
        official: true,
      },
      'github',
    )
    const githubIssues = scoreSearchCandidate(
      { title: 'GitHub Issues', slug: 'github-issues', publisher: 'Kettu', official: true },
      'github',
    )
    const descOnly = scoreSearchCandidate(
      {
        title: 'Release helper',
        slug: 'release-helper',
        publisher: 'Kettu',
        description: 'Publishes release notes to GitHub automatically',
        official: true,
      },
      'github',
    )
    const unreviewedFork = scoreSearchCandidate(
      {
        title: 'github-enterprise-mcp',
        slug: 'io.github.dev/github-enterprise-mcp',
        publisher: 'dev',
        official: false,
      },
      'github',
    )

    const unreviewedExact = scoreSearchCandidate(
      {
        title: 'github',
        slug: 'io.github.mcparmory/github',
        publisher: 'mcparmory',
        official: false,
      },
      'github',
    )

    expect(githubMcp).toBeGreaterThan(githubIssues)
    expect(githubIssues).toBeGreaterThan(unreviewedExact)
    expect(githubIssues).toBeGreaterThan(unreviewedFork)
    expect(githubIssues).toBeGreaterThan(descOnly)
  })

  it('gives official tie-breaker boost without letting description-only official beat exact community title', () => {
    const exactCommunity = scoreSearchCandidate(
      { title: 'Sentry', slug: 'sentry', publisher: '@alice', official: false },
      'sentry',
    )
    const descOfficial = scoreSearchCandidate(
      {
        title: 'Incident workflow',
        description: 'Pulls stack traces from Sentry',
        publisher: 'Kettu',
        official: true,
      },
      'sentry',
    )
    expect(exactCommunity).toBeGreaterThan(descOfficial)
  })
})

describe('splitHighlightSegments', () => {
  it('highlights case-insensitive matches and preserves original casing', () => {
    expect(splitHighlightSegments('GitHub Issues', 'github')).toEqual([
      { text: 'GitHub', match: true },
      { text: ' Issues', match: false },
    ])
  })

  it('escapes regex metacharacters safely', () => {
    expect(splitHighlightSegments('Use ASP.NET (core)', 'asp.net')).toEqual([
      { text: 'Use ', match: false },
      { text: 'ASP.NET', match: true },
      { text: ' (core)', match: false },
    ])
  })

  it('returns plain text when query is empty', () => {
    expect(splitHighlightSegments('GitHub', '   ')).toEqual([{ text: 'GitHub', match: false }])
  })
})

describe('summarizeListDescription', () => {
  it('keeps short descriptions verbatim', () => {
    expect(summarizeListDescription('Connect AI assistants to GitHub.')).toBe(
      'Connect AI assistants to GitHub.',
    )
  })

  it('extracts the complete opening sentence of long multi-sentence skill prompts without ellipsis', () => {
    const longPrompt =
      'Use this skill whenever the user wants to do anything with PDF files. This includes reading or extracting text/tables from PDFs, combining or merging multiple PDFs into one, splitting PDFs apart, rotating pages, adding watermarks, creating new PDFs, filling PDF forms, and OCR.'
    const summary = summarizeListDescription(longPrompt)
    expect(summary).toBe('Use this skill whenever the user wants to do anything with PDF files.')
    expect(summary).not.toContain('…')
    expect(summary).not.toContain('...')
  })

  it('does not split inside ASP.NET product names', () => {
    const text =
      'Build, review, refactor, or architect ASP.NET Core web applications using current official guidance. Use when working on Blazor Web Apps, Razor Pages, MVC, Minimal APIs, controller-based Web APIs, SignalR, gRPC, and upgrades.'
    expect(summarizeListDescription(text)).toBe(
      'Build, review, refactor, or architect ASP.NET Core web applications using current official guidance.',
    )
  })

  it('backtracks to the last complete sentence when upstream text ends with an ellipsis', () => {
    expect(
      summarizeListDescription('Draft three screens for review. Then check them at small...'),
    ).toBe('Draft three screens for review.')
    expect(summarizeListDescription('完整的第一句话。第二句被截断了…… ')).toBe('完整的第一句话。')
  })

  it('strips trailing ellipses and dangling connectors when no complete sentence precedes them', () => {
    expect(
      summarizeListDescription(
        'Write the behavior down as a spec for your review, turn it into failing tests, then build until they pass without...',
      ),
    ).toBe(
      'Write the behavior down as a spec for your review, turn it into failing tests, then build until they pass',
    )
    expect(
      summarizeListDescription(
        'Bidirectional GitHub Bot channel for Kettu Bots supporting both Kettu Cloud Connector (@kettu-bots real-time push) and...',
      ),
    ).toBe(
      'Bidirectional GitHub Bot channel for Kettu Bots supporting both Kettu Cloud Connector (@kettu-bots real-time push)',
    )
    expect(summarizeListDescription('Monitors pull requests, issues, or… ')).toBe(
      'Monitors pull requests, issues',
    )
    expect(summarizeListDescription('自动整理工单、代码评审和…')).toBe('自动整理工单、代码评审')
  })
})
