import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MigrationApplyResult, MigrationPlanPreview } from '@shared/migration-contract'
import { ImportBotDialog } from '@renderer/features/migration/import-bot-dialog'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { useMigrationStore } from '@renderer/stores/migration'
import { useProjectsStore } from '@renderer/stores/projects'
import { mountGuard, seedStores, settle } from './fixtures'

const bridge = window.kettu as unknown as Record<string, unknown>

afterEach(() => {
  cleanup()
  delete bridge['agents']
  vi.restoreAllMocks()
})

const DETECTED_ORCA_PREVIEW: MigrationPlanPreview = {
  plan: {
    schemaVersion: 1,
    migratorVersion: '0.1.0',
    generatedAt: '2026-12-21T00:00:00.000Z',
    sources: [
      {
        source: 'orca',
        label: 'Orca',
        detected: true,
        inspectedPaths: ['/Users/me/.orca/bots'],
        foundPaths: ['/Users/me/.orca/bots'],
      },
    ],
    projects: [],
    sessions: [],
    bots: [
      {
        id: 'orca-devops',
        source: 'orca',
        origin: 'orca',
        roleSource: 'SOUL.md',
        name: 'DevOps',
        handle: 'devops',
        description: 'CI checks, release verification, and production log diagnostics.',
        roleMarkdown: '# DevOps\nReview CI pipelines and logs.\n',
        memories: [
          { filename: 'MEMORY.md', content: '# Index\n' },
          { filename: 'memory/ci.md', content: 'Always verify checks before merging.' },
        ],
        skillRefs: ['.agents/skills/ci-audit', '.agents/skills/release-check'],
        routines: [
          { name: 'Morning CI check', schedule: '0 9 * * *', enabled: false },
          { name: 'Weekly digest', schedule: '0 10 * * 1', enabled: false },
        ],
        sourcePath: '/Users/me/.orca/bots/devops',
      },
      {
        id: 'orca-writer',
        source: 'orca',
        origin: 'orca',
        roleSource: 'SOUL.md',
        name: 'Writer',
        handle: 'writer',
        roleMarkdown: '# Writer\nDraft release notes.\n',
        memories: [{ filename: 'MEMORY.md', content: '# Notes\n' }],
        skillRefs: [],
        routines: [],
        sourcePath: '/Users/me/.orca/bots/writer',
      },
    ],
    repoInitScripts: [],
    skipped: [
      {
        source: 'orca',
        category: 'credential',
        label: 'Slack token',
        reason: 'External integration token skipped',
      },
      {
        source: 'orca',
        category: 'secret-memory',
        label: 'DevOps/memory/leaked.md',
        reason: 'Memory skipped because it contains suspected secret',
        path: 'memory/leaked.md',
      },
    ],
    warnings: [],
  },
  migrator: {
    version: '0.1.0',
    sizeBytes: 31_120,
    sha256: 'a'.repeat(64),
    verified: true,
  },
  sourceKind: 'orca',
  sourceLabel: 'Orca',
  summary: {
    projectsTotal: 0,
    projectsNew: 0,
    projectsAlreadyAdded: 0,
    projectNames: [],
    externalWorktreesCount: 0,
    sessionsTotal: 0,
    sessionsNew: 0,
    sessionsAlreadyImported: 0,
    sessionsNativeCount: 0,
    sessionsReplicaCount: 0,
    botsTotal: 2,
    botNames: ['DevOps', 'Writer'],
    botMemoriesCount: 3,
    botSkillRefsCount: 2,
    botPausedRoutinesCount: 2,
    repoInitScriptsCount: 0,
    repoInitScriptFilenames: [],
    repoInitScriptPreviews: [],
    skippedCount: 2,
    skippedItems: [],
  },
}

const ZIP_EXPORT_PREVIEW: MigrationPlanPreview = {
  plan: {
    schemaVersion: 1,
    migratorVersion: 'offline-zip',
    generatedAt: '2026-12-21T00:00:00.000Z',
    sources: [],
    projects: [],
    sessions: [],
    bots: [
      {
        id: 'offline-zip-release-helper',
        source: 'orca',
        origin: 'kettu-zip',
        roleSource: 'ROLE.md',
        name: 'Release Helper',
        handle: 'release-helper',
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        roleMarkdown: '# Release Helper\nPrepares changelogs and release checklists.\n',
        memories: [
          { filename: 'MEMORY.md', content: '# Index\n' },
          { filename: 'memory/checklist.md', content: 'Tag releases after CI passes.' },
        ],
        skillRefs: [],
        routines: [{ name: 'Release check', schedule: '0 8 * * 5', enabled: false }],
        sourcePath: '/Users/me/Downloads/release-helper-2026-12.zip',
        workspaceFileCount: 3,
        workspaceMarkdownCount: 3,
        archiveSizeBytes: 49_152,
        zipChecked: true,
      },
    ],
    repoInitScripts: [],
    skipped: [],
    warnings: [],
  },
  migrator: null,
  sourceKind: 'offline',
  sourceLabel: 'release-helper-2026-12.zip',
  summary: {
    projectsTotal: 0,
    projectsNew: 0,
    projectsAlreadyAdded: 0,
    projectNames: [],
    externalWorktreesCount: 0,
    sessionsTotal: 0,
    sessionsNew: 0,
    sessionsAlreadyImported: 0,
    sessionsNativeCount: 0,
    sessionsReplicaCount: 0,
    botsTotal: 1,
    botNames: ['Release Helper'],
    botMemoriesCount: 2,
    botSkillRefsCount: 0,
    botPausedRoutinesCount: 1,
    repoInitScriptsCount: 0,
    repoInitScriptFilenames: [],
    repoInitScriptPreviews: [],
    skippedCount: 0,
    skippedItems: [],
  },
}

describe.each(['en', 'zh-CN'] as const)('ImportBotDialog mounts (%s)', (locale) => {
  it('mounts detected Orca state, colliding Kettu .zip state, and empty state without crashing', async () => {
    applyLanguage(locale)
    seedStores()
    useProjectsStore.setState({
      projects: [
        { name: 'Kettu', path: '/workspace/kettu' },
        { name: 'website', path: '/workspace/website' },
      ] as never,
    })
    useBotsStore.setState({
      byId: {
        'bot-existing-1': {
          id: 'bot-existing-1',
          name: 'Release Helper',
          handle: 'release-helper',
        } as never,
      },
      homes: { 'bot-existing-1': null },
    })
    useMigrationStore.setState({
      byHost: {
        local: {
          loaded: true,
          loading: false,
          sources: DETECTED_ORCA_PREVIEW.plan.sources,
          cache: null,
          canMigrate: false,
          error: null,
        },
      },
    })

    const guard = mountGuard()
    try {
      const detectedView = render(
        <ImportBotDialog
          open
          hostId={null}
          initialDetectedPreview={DETECTED_ORCA_PREVIEW}
          disableAutoScan
          onClose={() => {}}
        />,
        guard.rootOptions,
      )
      await settle()
      guard.expectNoCrash('ImportBotDialog (detected Orca)')
      detectedView.unmount()

      const zipView = render(
        <ImportBotDialog
          open
          hostId={null}
          initialDetectedPreview={DETECTED_ORCA_PREVIEW}
          initialOffline={{
            targetPath: '/Users/me/Downloads/release-helper-2026-12.zip',
            preview: ZIP_EXPORT_PREVIEW,
          }}
          disableAutoScan
          onClose={() => {}}
        />,
        guard.rootOptions,
      )
      await settle()
      guard.expectNoCrash('ImportBotDialog (Kettu .zip collision)')
      zipView.unmount()

      const overflowPreview: MigrationPlanPreview = {
        ...ZIP_EXPORT_PREVIEW,
        plan: {
          ...ZIP_EXPORT_PREVIEW.plan,
          bots: [
            {
              ...ZIP_EXPORT_PREVIEW.plan.bots[0]!,
              workspaceFileCount: 205,
              workspaceMarkdownCount: 205,
            },
          ],
          skipped: [
            {
              source: 'orca',
              category: 'unsupported',
              label: 'Release Helper/space/file-201.md',
              reason: 'Workspace import is limited to 200 files, so this file was not imported.',
              path: 'file-201.md',
            },
            {
              source: 'orca',
              category: 'unsupported',
              label: 'Release Helper/space/file-202.md',
              reason: 'Workspace import is limited to 200 files, so this file was not imported.',
              path: 'file-202.md',
            },
          ],
        },
      }
      const overflowView = render(
        <ImportBotDialog
          open
          hostId={null}
          initialOffline={{
            targetPath: '/Users/me/Downloads/release-helper-2026-12.zip',
            preview: overflowPreview,
          }}
          disableAutoScan
          onClose={() => {}}
        />,
        guard.rootOptions,
      )
      await settle()
      guard.expectNoCrash('ImportBotDialog (workspace overflow warning)')
      overflowView.unmount()

      const emptyView = render(
        <ImportBotDialog open hostId={null} disableAutoScan onClose={() => {}} />,
        guard.rootOptions,
      )
      await settle()
      guard.expectNoCrash('ImportBotDialog (empty state)')
      emptyView.unmount()
    } finally {
      guard.restore()
    }
  })

  it('surfaces a warning notice instead of closing when migration.apply returns skippedItems or warnings (#13014)', async () => {
    applyLanguage(locale)
    seedStores()
    useBotsStore.setState({ byId: {}, homes: {} })

    const baseResult: MigrationApplyResult = {
      projectsAdded: 0,
      projectsSkipped: 0,
      sessionsImported: 0,
      sessionsNativeImported: 0,
      sessionsReplicaImported: 0,
      sessionsSkipped: 0,
      sessionsFailed: 0,
      botsCreated: 1,
      botMemoriesImported: 2,
      botRoutinesCreatedPaused: 1,
      repoInitScriptsSaved: 0,
      skippedItems: [],
      warnings: [],
      cacheCleared: true,
      errors: [],
      createdBotIds: ['bot-created-1'],
    }

    const guard = mountGuard()
    try {
      // 1. Partial restore with skippedItems stays open and surfaces the skipped file and reason.
      const onCloseSkipped = vi.fn()
      bridge['agents'] = {
        request: vi.fn(async (method: string) => {
          if (method === 'migration.apply') {
            return {
              ...baseResult,
              skippedItems: [
                {
                  source: 'orca',
                  category: 'unsupported',
                  label: 'Release Helper/space/sample.bin',
                  reason: 'The file is larger than 2 MB.',
                  path: 'sample.bin',
                },
              ],
            } satisfies MigrationApplyResult
          }
          if (method === 'bots.list') return []
          return null
        }),
      }
      const skippedView = render(
        <ImportBotDialog
          open
          hostId={null}
          initialOffline={{
            targetPath: '/Users/me/Downloads/release-helper.zip',
            preview: ZIP_EXPORT_PREVIEW,
          }}
          disableAutoScan
          onClose={onCloseSkipped}
        />,
        guard.rootOptions,
      )
      await settle()
      fireEvent.click(within(document.body).getByTestId('import-bot-confirm'))
      const warningsList = await within(document.body).findByTestId('import-bot-warnings')
      expect(warningsList.textContent).toContain('Release Helper/space/sample.bin')
      expect(warningsList.textContent).toContain('The file is larger than 2 MB.')
      expect(onCloseSkipped).not.toHaveBeenCalled()
      expect(within(document.body).queryByTestId('import-bot-confirm')).toBeNull()
      fireEvent.click(within(document.body).getByTestId('import-bot-done'))
      expect(onCloseSkipped).toHaveBeenCalledOnce()
      guard.expectNoCrash('ImportBotDialog (apply skippedItems warning)')
      skippedView.unmount()

      // 2. Partial restore with warnings stays open and surfaces the warning message.
      const onCloseWarn = vi.fn()
      bridge['agents'] = {
        request: vi.fn(async (method: string) => {
          if (method === 'migration.apply') {
            return {
              ...baseResult,
              warnings: [
                {
                  source: 'orca',
                  code: 'bot_workspace_partial',
                  label: 'Release Helper',
                  message: 'Workspace files could not be restored.',
                },
              ],
            } satisfies MigrationApplyResult
          }
          if (method === 'bots.list') return []
          return null
        }),
      }
      const warnView = render(
        <ImportBotDialog
          open
          hostId={null}
          initialOffline={{
            targetPath: '/Users/me/Downloads/release-helper.zip',
            preview: ZIP_EXPORT_PREVIEW,
          }}
          disableAutoScan
          onClose={onCloseWarn}
        />,
        guard.rootOptions,
      )
      await settle()
      fireEvent.click(within(document.body).getByTestId('import-bot-confirm'))
      const warnList = await within(document.body).findByTestId('import-bot-warnings')
      expect(warnList.textContent).toContain('Workspace files could not be restored.')
      expect(onCloseWarn).not.toHaveBeenCalled()
      guard.expectNoCrash('ImportBotDialog (apply warnings notice)')
      warnView.unmount()

      // 3. Clean apply (no skippedItems, no warnings) closes cleanly as before.
      const onCloseClean = vi.fn()
      bridge['agents'] = {
        request: vi.fn(async (method: string) => {
          if (method === 'migration.apply') return baseResult
          if (method === 'bots.list') return []
          return null
        }),
      }
      const cleanView = render(
        <ImportBotDialog
          open
          hostId={null}
          initialOffline={{
            targetPath: '/Users/me/Downloads/release-helper.zip',
            preview: ZIP_EXPORT_PREVIEW,
          }}
          disableAutoScan
          onClose={onCloseClean}
        />,
        guard.rootOptions,
      )
      await settle()
      fireEvent.click(within(document.body).getByTestId('import-bot-confirm'))
      await waitFor(() => expect(onCloseClean).toHaveBeenCalledOnce())
      guard.expectNoCrash('ImportBotDialog (clean apply closes)')
      cleanView.unmount()
    } finally {
      guard.restore()
    }
  })
})
