// Unit tests for harness lag/drift pure logic: out-of-range detection, ACP Registry drift
// classification, advisory failure merging, and stable issue title/deduplication rules.

import { describe, expect, it } from 'vitest'
import { followsRegistry, parseRegistry, registryRelease } from '../../src/agent-host/registry'
import { compareVersions } from '../../src/agent-host/versions'
import {
  driftIssueSpecs,
  earliestNewerStablePublish,
  evaluateOutOfRange,
  evaluateRegistryDrift,
  extractGitHubRepo,
  isDuplicateIssue,
  isInternalDevVersion,
  mergeAdvisoryFailures,
  normalizeReleaseTag,
  outOfRangeCandidates,
  parseRegistryPackage,
} from './drift-logic.mjs'

describe('version and identifier helpers', () => {
  it('filters 0.0.0* internal stage/dev builds and invalid versions', () => {
    expect(isInternalDevVersion('0.0.0-stage.1')).toBe(true)
    expect(isInternalDevVersion('0.0.0-v2-393')).toBe(true)
    expect(isInternalDevVersion('0.0.0')).toBe(true)
    expect(isInternalDevVersion('not-a-version')).toBe(true)
    expect(isInternalDevVersion('0.4.0-rc.1')).toBe(false)
    expect(isInternalDevVersion('7.11.3')).toBe(false)
  })

  it('parses npm and uvx Registry package specs', () => {
    expect(parseRegistryPackage('@kilocode/cli@7.8.32', 'npx')).toBe('@kilocode/cli')
    expect(parseRegistryPackage('deepagents-acp@0.1.7', 'npx')).toBe('deepagents-acp')
    expect(parseRegistryPackage('fast-agent-acp==0.10.66', 'uvx')).toBe('fast-agent-acp')
    expect(parseRegistryPackage('minion-code@0.1.44', 'uvx')).toBe('minion-code')
  })

  it('extracts GitHub repos and normalizes release tags', () => {
    expect(extractGitHubRepo('https://github.com/vinhnx/VTCode')).toEqual({
      owner: 'vinhnx',
      repo: 'VTCode',
      slug: 'vinhnx/VTCode',
    })
    expect(extractGitHubRepo('https://github.com/org/repo.git')).toEqual({
      owner: 'org',
      repo: 'repo',
      slug: 'org/repo',
    })
    expect(extractGitHubRepo('https://example.com/foo')).toBeNull()

    expect(normalizeReleaseTag('v0.195.0')).toBe('0.195.0')
    expect(normalizeReleaseTag('0.195.0')).toBe('0.195.0')
    expect(normalizeReleaseTag('cli-v1.2.3-rc.1')).toBe('1.2.3-rc.1')
    expect(normalizeReleaseTag('nightly')).toBeNull()
  })
})

describe('out-of-range lookahead', () => {
  const deepseek = {
    id: 'deepseek',
    name: 'DeepSeek Harness',
    launch: {
      kind: 'package',
      package: '@deepseek-ai/dsh',
      fromVendor: true,
      updates: '~0.2.2-rc.2 || ~0.3.0-rc.2',
    },
  }
  const claude = {
    id: 'claude-code',
    name: 'Claude Code',
    launch: {
      kind: 'package',
      package: '@anthropic-ai/claude-agent-sdk',
      library: true,
      fromVendor: true,
      updates: '~0.3.314',
    },
  }
  const autohand = {
    id: 'autohand',
    name: 'Autohand Code',
    launch: {
      kind: 'package',
      package: '@autohandai/autohand-acp',
      fromVendor: true,
    },
  }
  const gemini = {
    id: 'gemini',
    name: 'Gemini CLI',
    launch: { kind: 'package', package: '@google/gemini-cli' },
  }

  it('selects only vendor package harnesses with an updates ceiling', () => {
    const picked = outOfRangeCandidates([deepseek, claude, autohand, gemini])
    expect(picked.map((def) => def.id)).toEqual(['deepseek', 'claude-code'])
  })

  it('flags versions strictly above updates range and ignores in-range, older, or 0.0.0-* builds', () => {
    expect(
      evaluateOutOfRange(deepseek, {
        latest: '0.4.0-rc.1',
        publishedAt: '2026-12-20T00:00:00.000Z',
      }),
    ).toEqual({
      harness: 'deepseek',
      name: 'DeepSeek Harness',
      package: '@deepseek-ai/dsh',
      range: '~0.2.2-rc.2 || ~0.3.0-rc.2',
      latest: '0.4.0-rc.1',
      publishedAt: '2026-12-20T00:00:00.000Z',
    })

    expect(evaluateOutOfRange(claude, { latest: '0.3.358', publishedAt: null })).toBeNull()
    expect(evaluateOutOfRange(claude, { latest: '0.4.0', publishedAt: null })).toMatchObject({
      harness: 'claude-code',
      latest: '0.4.0',
    })
    // Below range (rollback) and internal 0.0.0-* dev builds are ignored.
    expect(evaluateOutOfRange(claude, { latest: '0.3.100', publishedAt: null })).toBeNull()
    expect(evaluateOutOfRange(deepseek, { latest: '0.0.0-stage.1', publishedAt: null })).toBeNull()
  })
})

describe('earliestNewerStablePublish', () => {
  it('picks the earliest stable publish strictly newer than the registry version', () => {
    const timeMap = {
      '7.8.32': '2026-11-20T14:52:27.952Z',
      '7.8.36': '2026-11-26T18:35:39.359Z',
      '7.9.0-rc.1': '2026-11-25T00:00:00.000Z',
      '0.0.0-v2-393': '2026-11-21T00:00:00.000Z',
      '7.11.3': '2026-12-23T19:27:52.581Z',
    }
    expect(earliestNewerStablePublish('7.8.32', '7.11.3', timeMap, compareVersions)).toEqual({
      version: '7.8.36',
      publishedAt: '2026-11-26T18:35:39.359Z',
    })
  })
})

describe('evaluateRegistryDrift', () => {
  const binaryDist = {
    'linux-x86_64': {
      archive: 'https://example.com/app-linux.tar.gz',
      cmd: './app',
      sha256: 'a'.repeat(64),
    },
  }

  const registryAgents = parseRegistry({
    agents: [
      {
        id: 'gitlab-duo',
        name: 'GitLab Duo',
        version: '10.11.0',
        distribution: { binary: binaryDist },
      },
      { id: 'harn', name: 'Harn', version: '0.10.205', distribution: { binary: binaryDist } },
      {
        id: 'kimi',
        name: 'Kimi CLI (Legacy)',
        version: '1.52.0',
        distribution: { binary: binaryDist },
      },
      {
        id: 'opencode-v2',
        name: 'OpenCode (legacy ID)',
        version: '2.6.7',
        distribution: { binary: binaryDist },
      },
      { id: 'opencode', name: 'OpenCode', version: '2.6.7', distribution: { binary: binaryDist } },
      {
        id: 'antigravity-acp',
        name: 'Google Antigravity',
        version: '1.6.2',
        distribution: { binary: binaryDist },
      },
      {
        id: 'claude-acp',
        name: 'Claude Agent',
        version: '0.120.1',
        distribution: { binary: binaryDist },
      },
      {
        id: 'autohand',
        name: 'Autohand Code',
        version: '0.9.16',
        distribution: { binary: binaryDist },
      },
      {
        id: 'muse-code',
        name: 'Muse Code',
        version: '1.5.5',
        distribution: { binary: binaryDist },
      },
      {
        id: 'minimax-code',
        name: 'MiniMax Code',
        version: '0.9.2',
        distribution: { npx: { package: '@minimax-ai/code-acp@0.9.2' } },
      },
      {
        id: 'renamed-agent',
        name: 'Renamed Agent',
        version: '1.0.0',
        distribution: { npx: { package: '@vendor/new-acp@1.0.0' } },
      },
      {
        id: 'deepagents',
        name: 'DeepAgents',
        version: '0.1.7',
        distribution: { npx: { package: 'deepagents-acp@0.1.7' } },
      },
      {
        id: 'fast-agent',
        name: 'fast-agent',
        version: '0.10.66',
        distribution: { uvx: { package: 'fast-agent-acp==0.10.66' } },
      },
      {
        id: 'vtcode',
        name: 'VT Code',
        version: '0.96.14',
        repository: 'https://github.com/vinhnx/VTCode',
        distribution: { binary: binaryDist },
      },
      {
        id: 'kilo',
        name: 'Kilo',
        version: '7.8.32',
        distribution: { binary: binaryDist, npx: { package: '@kilocode/cli@7.8.32' } },
      },
      {
        id: 'fresh-agent',
        name: 'Fresh Agent',
        version: '1.0.0',
        distribution: { npx: { package: 'fresh-agent@1.0.0' } },
      },
      {
        id: 'grok-build',
        name: 'Grok Build',
        version: '1.0.121',
        distribution: { npx: { package: '@xai-official/grok@1.0.121' } },
      },
    ],
  })

  const catalog = [
    // Direct-managed harnesses must NOT trigger distribution-drift.
    {
      id: 'claude-code',
      name: 'Claude Code',
      registryId: 'claude-acp',
      protocol: 'claude-sdk',
      launch: { kind: 'package', package: '@anthropic-ai/claude-agent-sdk', fromVendor: true },
      cli: { command: 'claude' },
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      registryId: 'opencode',
      launch: { kind: 'binary', command: 'opencode', args: ['acp'] },
      cli: { command: 'opencode' },
    },
    {
      id: 'antigravity',
      name: 'Google Antigravity',
      registryId: 'antigravity-acp',
      launch: { kind: 'binary', command: 'agy', args: ['acp'] },
      cli: { command: 'agy' },
    },
    // Drifted distributions.
    {
      id: 'autohand',
      name: 'Autohand Code',
      registryId: 'autohand',
      launch: { kind: 'package', package: '@autohandai/autohand-acp', fromVendor: true },
    },
    {
      id: 'muse',
      name: 'Muse Code',
      registryId: 'muse',
      launch: { kind: 'binary', command: 'muse', args: ['acp'] },
      installs: { archive: { fromVendor: true } },
    },
    {
      id: 'minimax',
      name: 'MiniMax Code',
      registryId: 'minimax-code',
      launch: { kind: 'binary', command: 'mcode', args: ['acp'] },
      installs: { npm: '@minimax-ai/code' },
    },
    {
      id: 'renamed',
      name: 'Renamed Agent',
      registryId: 'renamed-agent',
      launch: { kind: 'package', package: '@vendor/old-acp' },
    },
    // Quarantined & lagging harnesses.
    {
      id: 'deepagents',
      name: 'DeepAgents',
      registryId: 'deepagents',
      launch: { kind: 'package', package: 'deepagents-acp' },
    },
    {
      id: 'fast-agent',
      name: 'fast-agent',
      registryId: 'fast-agent',
      launch: { kind: 'uvx', package: 'fast-agent-acp', args: ['-x'] },
    },
    {
      id: 'vtcode',
      name: 'VT Code',
      registryId: 'vtcode',
      launch: { kind: 'binary', command: 'vtcode', args: ['acp'] },
      installs: { archive: {} },
    },
    {
      id: 'kilo',
      name: 'Kilo Code',
      registryId: 'kilo',
      launch: { kind: 'binary', command: 'kilo', args: ['acp'] },
      installs: { archive: {}, npm: '@kilocode/cli' },
    },
    {
      id: 'fresh',
      name: 'Fresh Agent',
      registryId: 'fresh-agent',
      launch: { kind: 'package', package: 'fresh-agent' },
    },
    {
      id: 'grok',
      name: 'Grok',
      registryId: 'grok-build',
      launch: { kind: 'package', package: '@xai-official/grok' },
    },
  ]

  const quarantine = {
    deepagents: 'Missing npm dependency',
    'fast-agent': 'Wheel issue',
    vtcode: 'Missing windows builds',
  }

  const upstream = new Map([
    [
      'deepagents',
      {
        source: 'npm',
        packageOrRepo: 'deepagents-acp',
        latest: '0.1.48',
        publishedAt: '2026-12-22T00:00:00.000Z',
        timeMap: { '0.1.48': '2026-12-22T00:00:00.000Z' },
      },
    ],
    [
      'fast-agent',
      {
        source: 'pypi',
        packageOrRepo: 'fast-agent-acp',
        latest: '0.11.6',
        publishedAt: '2026-12-20T00:00:00.000Z',
      },
    ],
    [
      'vtcode',
      {
        source: 'github',
        packageOrRepo: 'vinhnx/VTCode',
        latest: '0.195.0',
        publishedAt: null,
      },
    ],
    [
      'kilo',
      {
        source: 'npm',
        packageOrRepo: '@kilocode/cli',
        latest: '7.11.3',
        publishedAt: '2026-12-23T19:00:00.000Z',
        timeMap: {
          '7.8.32': '2026-11-20T14:52:27.952Z',
          '7.8.36': '2026-11-26T18:35:39.359Z',
          '7.11.3': '2026-12-23T19:00:00.000Z',
        },
      },
    ],
    [
      'fresh',
      {
        source: 'npm',
        packageOrRepo: 'fresh-agent',
        latest: '1.0.1',
        publishedAt: '2026-12-26T00:00:00.000Z',
        timeMap: { '1.0.1': '2026-12-26T00:00:00.000Z' },
      },
    ],
    [
      'grok',
      {
        source: 'npm',
        packageOrRepo: '@xai-official/grok',
        latest: '1.0.116',
        publishedAt: '2026-12-01T00:00:00.000Z',
        timeMap: { '1.0.116': '2026-12-01T00:00:00.000Z' },
      },
    ],
  ])

  it('detects all four drift categories with zero false positives', () => {
    const findings = evaluateRegistryDrift({
      catalog,
      retiredIds: ['agoragentic', 'harn'],
      registryAgents,
      quarantine,
      upstream,
      followsRegistry,
      registryRelease,
      compareVersions,
      now: new Date('2026-12-28T00:00:00.000Z'),
      lagDays: 7,
    })

    expect(findings.map((f) => `${f.kind}:${f.id}`)).toEqual([
      'new-in-registry:gitlab-duo',
      'distribution-drift:autohand',
      'distribution-drift:minimax',
      'distribution-drift:muse',
      'distribution-drift:renamed',
      'quarantined-lag:deepagents',
      'quarantined-lag:fast-agent',
      'quarantined-lag:vtcode',
      'registry-lag:kilo',
    ])

    const museDrift = findings.find((f) => f.id === 'muse')
    expect(museDrift?.matchedBy).toBe('name')
    expect(museDrift?.registryId).toBe('muse-code')

    const kiloLag = findings.find((f) => f.id === 'kilo')
    expect(kiloLag?.lagSinceVersion).toBe('7.8.36')
    expect(kiloLag?.lagDays).toBe(31)
  })

  it('degrades gracefully without false registry-lag when quarantine.json is unavailable', () => {
    const findings = evaluateRegistryDrift({
      catalog,
      retiredIds: ['agoragentic', 'harn'],
      registryAgents,
      quarantine: null,
      upstream,
      followsRegistry,
      registryRelease,
      compareVersions,
      now: new Date('2026-12-28T00:00:00.000Z'),
      lagDays: 7,
    })

    // Still catches new-in-registry and distribution-drift, without misclassifying quarantined entries.
    expect(findings.map((f) => `${f.kind}:${f.id}`)).toEqual([
      'new-in-registry:gitlab-duo',
      'distribution-drift:autohand',
      'distribution-drift:minimax',
      'distribution-drift:muse',
      'distribution-drift:renamed',
    ])
  })
})

describe('advisory failure tracking and issue deduplication', () => {
  it('counts consecutive advisory failures and resets on pass', () => {
    const previous = [
      { harness: 'trae', kind: 'version-check', status: 'fail', failures: 1 },
      { harness: 'pi', kind: 'pi-rpc', status: 'fail', failures: 2 },
    ]
    const current = [
      { harness: 'trae', kind: 'version-check', status: 'fail' },
      { harness: 'kiro', kind: 'version-check', status: 'fail' },
      { harness: 'pi', kind: 'pi-rpc', status: 'pass' },
    ]
    expect(mergeAdvisoryFailures(current, previous)).toEqual([
      { harness: 'trae', kind: 'version-check', status: 'fail', failures: 2 },
      { harness: 'kiro', kind: 'version-check', status: 'fail', failures: 1 },
      { harness: 'pi', kind: 'pi-rpc', status: 'pass', failures: 0 },
    ])
  })

  it('generates stable issue titles and respects minAdvisoryFailures', () => {
    const specs = driftIssueSpecs({
      generatedAt: '2026-12-28T00:00:00.000Z',
      outOfRange: [
        {
          harness: 'deepseek',
          name: 'DeepSeek Harness',
          package: '@deepseek-ai/dsh',
          range: '~0.2.2-rc.2 || ~0.3.0-rc.2',
          latest: '0.4.0-rc.1',
          publishedAt: '2026-12-20T00:00:00.000Z',
        },
      ],
      registryDrift: [
        {
          kind: 'new-in-registry',
          id: 'gitlab-duo',
          name: 'GitLab Duo',
          registryId: 'gitlab-duo',
          registryVersion: '10.11.0',
          distributions: ['binary'],
          repository: 'https://gitlab.com/gitlab-org/gitlab-lsp',
          detail: 'Listed in the ACP Registry at 10.11.0.',
        },
      ],
      advisory: [
        {
          harness: 'trae',
          name: 'TRAE CLI',
          kind: 'version-check',
          status: 'fail',
          failures: 2,
          detail: 'HTTP 404',
          url: 'https://example.com/latest.json',
          checkedAt: '2026-12-28T00:00:00.000Z',
        },
        {
          harness: 'kiro',
          name: 'Kiro CLI',
          kind: 'version-check',
          status: 'fail',
          failures: 1,
          detail: 'HTTP 502',
          url: 'https://example.com/manifest.json',
          checkedAt: '2026-12-28T00:00:00.000Z',
        },
        {
          harness: 'pi',
          name: 'Pi',
          kind: 'pi-rpc',
          version: '1.13.0',
          status: 'fail',
          step: 'handshake',
          failures: 2,
          detail: 'get_state failed',
          log: 'error line',
          checkedAt: '2026-12-28T00:00:00.000Z',
        },
      ],
    })

    expect(specs.map((spec) => ({ title: spec.title, type: spec.type }))).toEqual([
      { title: 'Harness update out of range: DeepSeek Harness 0.4.0-rc.1', type: 'Task' },
      { title: 'Harness registry drift: gitlab-duo (new-in-registry)', type: 'Task' },
      { title: 'Harness check advisory: TRAE CLI version check', type: 'Bug' },
      { title: 'Harness check advisory: Pi 1.13.0', type: 'Bug' },
    ])
  })

  it('deduplicates by exact open/closed title and open prefix for versioned alerts', () => {
    const outOfRangeSpec = {
      title: 'Harness update out of range: DeepSeek Harness 0.4.0-rc.2',
      openPrefix: 'Harness update out of range: DeepSeek Harness ',
    }
    const driftSpec = {
      title: 'Harness registry drift: gitlab-duo (new-in-registry)',
      openPrefix: null,
    }

    // Closed exact match suppresses re-filing.
    expect(
      isDuplicateIssue(driftSpec, [
        { title: 'Harness registry drift: gitlab-duo (new-in-registry)', state: 'CLOSED' },
      ]),
    ).toBe(true)

    // Open earlier version for same harness suppresses follow-up rc spam.
    expect(
      isDuplicateIssue(outOfRangeSpec, [
        { title: 'Harness update out of range: DeepSeek Harness 0.4.0-rc.1', state: 'OPEN' },
      ]),
    ).toBe(true)

    // Closed earlier version does NOT suppress a newer out-of-range version.
    expect(
      isDuplicateIssue(outOfRangeSpec, [
        { title: 'Harness update out of range: DeepSeek Harness 0.4.0-rc.1', state: 'CLOSED' },
      ]),
    ).toBe(false)
  })
})
