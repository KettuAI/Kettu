import { describe, expect, it } from 'vitest'
import {
  isBotOnlyMigrationPlan,
  MIGRATION_SCHEMA_VERSION,
  proposeStandaloneBotIdentity,
  trustedMigrator,
  validateMigrationPlanV1,
  validateMigratorManifest,
} from './migration-contract'

const VALID_SHA256 = 'a'.repeat(64)

describe('trustedMigrator', () => {
  it('allows a helper only once both its size and its checksum are known', () => {
    const release = { tag: 'v0.1.0', version: '0.1.0' }
    expect(trustedMigrator({ ...release, sizeBytes: null, sha256: null })).toBeNull()
    expect(trustedMigrator({ ...release, sizeBytes: 31_120, sha256: null })).toBeNull()
    expect(trustedMigrator({ ...release, sizeBytes: null, sha256: VALID_SHA256 })).toBeNull()
    const pinned = { ...release, sizeBytes: 31_120, sha256: VALID_SHA256 }
    expect(trustedMigrator(pinned)).toEqual(pinned)
  })
})

function samplePlan() {
  return {
    schemaVersion: MIGRATION_SCHEMA_VERSION,
    migratorVersion: '0.1.0',
    generatedAt: '2026-12-21T10:00:00.000Z',
    sources: [
      {
        source: 'orca',
        label: 'Orca',
        detected: true,
        inspectedPaths: ['/Users/dev/.orca/bots'],
        foundPaths: ['/Users/dev/.orca/bots'],
      },
    ],
    projects: [
      {
        id: 'proj-1',
        source: 'orca',
        name: 'kettu',
        path: '/Users/dev/code/kettu',
        worktreePaths: ['/Users/dev/orca/workspaces/kettu-feat'],
        defaultBranch: 'dev',
      },
    ],
    sessions: [
      {
        dedupeKey: 'claude-code\0\0sess-1',
        source: 'orca',
        harnessId: 'claude-code',
        canonicalConfigDir: null,
        nativeSessionId: 'sess-1',
        title: 'Refactor router',
        cwd: '/Users/dev/orca/workspaces/kettu-feat',
        projectRoot: '/Users/dev/code/kettu',
        externalWorktree: true,
        branch: 'feat/router',
        tier: 'A',
        transcript: [{ role: 'user', text: 'Inspect router' }],
      },
    ],
    bots: [
      {
        id: 'bot-1',
        source: 'orca',
        name: 'DevOps',
        handle: 'devops',
        roleMarkdown: '# DevOps\nReview releases.',
        memories: [{ filename: 'MEMORY.md', content: 'Always target dev first.' }],
        skillRefs: ['release-check'],
        routines: [
          {
            name: 'Nightly audit',
            schedule: '0 2 * * *',
            prompt: 'Audit open PRs',
            enabled: true, // Validator must coerce to false!
          },
        ],
        sourcePath: '/Users/dev/.orca/bots/devops',
      },
    ],
    repoInitScripts: [
      {
        source: 'orca',
        projectPath: '/Users/dev/code/kettu',
        filename: 'orca.yaml',
        filePath: '/Users/dev/code/kettu/orca.yaml',
        preview: 'pnpm install --frozen-lockfile',
        defaultSelected: true, // Validator must coerce to false!
      },
    ],
    skipped: [
      {
        source: 'orca',
        category: 'auth-home',
        label: 'codex-accounts',
        reason: 'Isolated auth directory excluded',
      },
    ],
    warnings: [
      {
        source: 'orca',
        code: 'partial_row',
        message: 'Skipped malformed history row',
      },
    ],
  }
}

describe('migration-contract validators', () => {
  it('validates a well-formed MigrationPlanV1 and forces routines paused & init scripts opt-in', () => {
    const result = validateMigrationPlanV1(samplePlan())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.plan.schemaVersion).toBe(1)
    expect(result.plan.bots[0]?.routines[0]?.enabled).toBe(false)
    expect(result.plan.repoInitScripts[0]?.defaultSelected).toBe(false)
    expect(result.plan.sessions[0]?.externalWorktree).toBe(true)
  })

  it('rejects unsupported schemaVersion and malformed sections', () => {
    expect(validateMigrationPlanV1({ ...samplePlan(), schemaVersion: 2 }).ok).toBe(false)
    expect(validateMigrationPlanV1(null).ok).toBe(false)
    expect(
      validateMigrationPlanV1({
        ...samplePlan(),
        sessions: [{ ...samplePlan().sessions[0], tier: 'Z' }],
      }).ok,
    ).toBe(false)
    expect(
      validateMigrationPlanV1({
        ...samplePlan(),
        sources: [{ ...samplePlan().sources[0], source: 'unknown-tool' }],
      }).ok,
    ).toBe(false)
  })

  it('validates MigratorReleaseManifest strictly', () => {
    const ok = validateMigratorManifest({
      schemaVersion: 1,
      version: '0.1.0',
      minNodeVersion: '22.5.0',
      generatedAt: '2026-12-21T10:00:00.000Z',
      sources: ['orca', 't3', 'paseo'],
      bundle: {
        filename: 'kettu-migrate.mjs',
        sizeBytes: 31120,
        sha256: VALID_SHA256.toUpperCase(),
      },
    })
    expect(ok.ok).toBe(true)
    if (!ok.ok) return
    expect(ok.manifest.bundle.sha256).toBe(VALID_SHA256)

    expect(
      validateMigratorManifest({
        schemaVersion: 1,
        version: '0.1.0',
        minNodeVersion: '22.5.0',
        generatedAt: '2026-12-21T10:00:00.000Z',
        sources: ['orca'],
        bundle: {
          filename: 'evil.mjs',
          sizeBytes: 100,
          sha256: VALID_SHA256,
        },
      }).ok,
    ).toBe(false)

    expect(
      validateMigratorManifest({
        schemaVersion: 1,
        version: '0.1.0',
        minNodeVersion: '22.5.0',
        generatedAt: '2026-12-21T10:00:00.000Z',
        sources: ['orca'],
        bundle: {
          filename: 'kettu-migrate.mjs',
          sizeBytes: 100,
          sha256: 'not-a-sha256',
        },
      }).ok,
    ).toBe(false)
  })

  it('classifies bot-only plans and proposes non-colliding standalone Bot identities', () => {
    const base = samplePlan()
    const parsed = validateMigrationPlanV1({
      ...base,
      projects: [],
      sessions: [],
      repoInitScripts: [],
      bots: [
        {
          ...base.bots[0],
          origin: 'kettu-zip',
          roleSource: 'ROLE.md',
          avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
          workspaceFileCount: 3,
          workspaceMarkdownCount: 2,
          archiveSizeBytes: 49_152,
          zipChecked: true,
        },
      ],
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(isBotOnlyMigrationPlan(parsed.plan)).toBe(true)
    expect(parsed.plan.bots[0]?.origin).toBe('kettu-zip')
    expect(parsed.plan.bots[0]?.avatar).toEqual({ kind: 'preset', preset: 'fox', palette: 'fox' })
    expect(parsed.plan.bots[0]?.zipChecked).toBe(true)

    const nonColliding = proposeStandaloneBotIdentity('Writer', 'writer', [
      { name: 'DevOps', handle: 'devops' },
    ])
    expect(nonColliding).toEqual({
      name: 'Writer',
      handle: 'writer',
      collided: false,
      existingName: null,
    })

    const colliding = proposeStandaloneBotIdentity('Release Helper', 'release-helper', [
      { name: 'Release Helper', handle: 'release-helper' },
      { name: 'Release Helper 2', handle: 'release-helper-2' },
    ])
    expect(colliding).toEqual({
      name: 'Release Helper 3',
      handle: 'release-helper-3',
      collided: true,
      existingName: 'Release Helper',
    })

    // Image avatars with arbitrary filenames must be stripped when validating JSON plans.
    const strippedAvatar = validateMigrationPlanV1({
      ...base,
      bots: [{ ...base.bots[0], avatar: { kind: 'image', file: 'avatar.png' } }],
    })
    expect(strippedAvatar.ok).toBe(true)
    if (strippedAvatar.ok) {
      expect(strippedAvatar.plan.bots[0]?.avatar).toBeUndefined()
    }
  })
})
