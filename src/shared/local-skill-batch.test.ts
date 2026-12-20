import { describe, expect, it } from 'vitest'
import enMarketplace from './locales/en/marketplace.json'
import zhMarketplace from './locales/zh-CN/marketplace.json'
import {
  analyzeLocalSkillBatchPreview,
  collectLocalSkillFolders,
  commonParentFolder,
  previewLocalSkillBatch,
  relativeSkillFolderLabel,
  resolveBatchItemConflictStrategy,
  runLocalSkillBatchInstall,
  type LocalSkillBatchItemOutcome,
  type LocalSkillBatchPreviewEntry,
} from './local-skill-batch'
import type {
  ExternalSkillConflictStrategy,
  ExternalSkillImportResult,
  LocalSkillPreview,
  MarketSkill,
} from './marketplace'

function makePreview(
  folder: string,
  name: string,
  options?: {
    files?: { path: string; size: number }[]
    allowedTools?: string[]
    conflictOrigin?: string
  },
): LocalSkillPreview {
  return {
    path: folder,
    name,
    description: `${name} description`,
    license: null,
    allowedTools: options?.allowedTools ?? [],
    skillMd: `---\nname: ${name}\ndescription: ${name} description\n---\n`,
    files: options?.files ?? [{ path: 'SKILL.md', size: 120 }],
    conflict: options?.conflictOrigin
      ? {
          id: `local:existing-${name}`,
          name,
          origin: options.conflictOrigin,
          description: `Existing ${name}`,
          skillMd: `---\nname: ${name}\n---\n`,
        }
      : null,
  }
}

function makeSkill(id: string, name: string, origin: string): MarketSkill {
  return {
    id,
    name,
    description: `${name} description`,
    source: 'local',
    origin,
    version: null,
    agents: 'all',
    on: true,
  }
}

describe('collectLocalSkillFolders', () => {
  it('collects all selected local skill folders in order without dropping items', () => {
    const folders = collectLocalSkillFolders([
      { kind: 'skill', localPath: '/Users/me/.agents/skills/alpha' },
      { kind: 'theme', localPath: '/Users/me/themes/nord' },
      { kind: 'skill', localPath: '/Users/me/.agents/skills/beta' },
      { kind: 'agent-plugin', localPath: '/Users/me/plugins/demo' },
      { kind: 'skill', localPath: '/Users/me/.agents/skills/gamma' },
      { kind: 'skill', localPath: '/Users/me/.agents/skills/beta' },
      { kind: 'skill', localPath: '' },
      { kind: 'skill' },
    ])

    expect(folders).toEqual([
      '/Users/me/.agents/skills/alpha',
      '/Users/me/.agents/skills/beta',
      '/Users/me/.agents/skills/gamma',
    ])
  })

  it('preserves single-skill selection as a one-element list', () => {
    expect(
      collectLocalSkillFolders([
        { kind: 'skill', localPath: 'C:\\Users\\me\\.agents\\skills\\solo' },
      ]),
    ).toEqual(['C:\\Users\\me\\.agents\\skills\\solo'])
  })
})

describe('commonParentFolder and relativeSkillFolderLabel', () => {
  it('computes shared parent across POSIX sibling and nested folders', () => {
    expect(
      commonParentFolder([
        '/Users/me/.agents/skills/alpha',
        '/Users/me/.agents/skills/beta',
        '/Users/me/.agents/skills/gamma',
      ]),
    ).toBe('/Users/me/.agents/skills')

    expect(
      commonParentFolder(['/Users/me/.agents/skills/alpha', '/Users/me/.agents/extra/beta']),
    ).toBe('/Users/me/.agents')
  })

  it('computes shared parent across Windows drive paths case-insensitively', () => {
    expect(
      commonParentFolder([
        'C:\\Users\\Me\\.agents\\skills\\alpha',
        'c:\\users\\me\\.agents\\skills\\beta',
      ]),
    ).toBe('C:\\Users\\Me\\.agents\\skills')

    expect(commonParentFolder(['C:\\alpha', 'C:\\beta'])).toBeNull()
    expect(commonParentFolder(['C:\\a\\one', 'D:\\a\\two'])).toBeNull()
  })

  it('returns null for fewer than two folders or filesystem root only', () => {
    expect(commonParentFolder([])).toBeNull()
    expect(commonParentFolder(['/Users/me/.agents/skills/only'])).toBeNull()
    expect(commonParentFolder(['/alpha', '/beta'])).toBeNull()
  })

  it('formats concise relative labels and falls back to basename', () => {
    expect(
      relativeSkillFolderLabel('/Users/me/.agents/skills/alpha', '/Users/me/.agents/skills'),
    ).toBe('alpha')
    expect(relativeSkillFolderLabel('/Users/me/.agents/group/alpha', '/Users/me/.agents')).toBe(
      'group/alpha',
    )
    expect(
      relativeSkillFolderLabel(
        'C:\\Users\\me\\.agents\\skills\\alpha',
        'C:\\Users\\me\\.agents\\skills',
      ),
    ).toBe('alpha')
    expect(relativeSkillFolderLabel('/Users/me/.agents/skills/alpha', null)).toBe('alpha')
  })
})

describe('analyzeLocalSkillBatchPreview and previewLocalSkillBatch', () => {
  it('aggregates files, bytes, allowedTools, and classifies existing and intra-batch conflicts', () => {
    const entries: LocalSkillBatchPreviewEntry[] = [
      {
        folder: '/agents/a/alpha',
        status: 'ready',
        preview: makePreview('/agents/a/alpha', 'alpha', {
          files: [
            { path: 'SKILL.md', size: 100 },
            { path: 'helper.py', size: 400 },
          ],
          allowedTools: ['Bash', 'Read'],
          conflictOrigin: '/existing/alpha',
        }),
      },
      {
        folder: '/agents/b/alpha',
        status: 'ready',
        preview: makePreview('/agents/b/alpha', 'alpha', {
          files: [{ path: 'SKILL.md', size: 200 }],
          allowedTools: ['Read', 'Write'],
          conflictOrigin: '/existing/alpha',
        }),
      },
      {
        folder: '/agents/a/beta',
        status: 'ready',
        preview: makePreview('/agents/a/beta', 'beta', {
          files: [{ path: 'SKILL.md', size: 150 }],
        }),
      },
      {
        folder: '/agents/b/beta',
        status: 'ready',
        preview: makePreview('/agents/b/beta', 'beta', {
          files: [{ path: 'SKILL.md', size: 150 }],
        }),
      },
      {
        folder: '/agents/broken',
        status: 'error',
        error: 'Symlinks are not allowed',
      },
    ]

    const summary = analyzeLocalSkillBatchPreview(entries)
    expect(summary.readyItems).toHaveLength(4)
    expect(summary.errorItems).toHaveLength(1)
    expect(summary.existingConflictCount).toBe(2)
    expect(summary.batchDuplicateCount).toBe(2)
    expect(summary.hasAnyConflict).toBe(true)
    expect(summary.totalFiles).toBe(5)
    expect(summary.totalBytes).toBe(1000)
    expect(summary.uniqueAllowedTools).toEqual(['Bash', 'Read', 'Write'])

    expect(
      summary.items.map((item) => [item.folder, item.conflictKind, item.duplicateOfFolder]),
    ).toEqual([
      ['/agents/a/alpha', 'existing', null],
      ['/agents/b/alpha', 'both', '/agents/a/alpha'],
      ['/agents/a/beta', 'none', null],
      ['/agents/b/beta', 'batch-duplicate', '/agents/a/beta'],
      ['/agents/broken', 'none', null],
    ])
  })

  it('previews all folders with bounded concurrency while isolating per-folder errors', async () => {
    const folders = ['/skills/one', '/skills/two', '/skills/bad', '/skills/three', '/skills/four']
    const progress: [number, number][] = []
    let active = 0
    let maxActive = 0

    const summary = await previewLocalSkillBatch(
      folders,
      async (folder) => {
        active++
        maxActive = Math.max(maxActive, active)
        await Promise.resolve()
        try {
          if (folder === '/skills/bad') throw new Error('Missing SKILL.md')
          return makePreview(folder, folder.split('/').at(-1)!)
        } finally {
          active--
        }
      },
      {
        concurrency: 2,
        onProgress: (done, total) => progress.push([done, total]),
      },
    )

    expect(maxActive).toBeLessThanOrEqual(2)
    expect(progress).toHaveLength(5)
    expect(progress.at(-1)).toEqual([5, 5])
    expect(summary.items.map((item) => [item.folder, item.status])).toEqual([
      ['/skills/one', 'ready'],
      ['/skills/two', 'ready'],
      ['/skills/bad', 'error'],
      ['/skills/three', 'ready'],
      ['/skills/four', 'ready'],
    ])
    expect(summary.errorItems[0]?.error).toBe('Missing SKILL.md')
    expect(summary.readyItems).toHaveLength(4)
  })
})

describe('resolveBatchItemConflictStrategy and runLocalSkillBatchInstall', () => {
  it('installs every selected skill in a multi-skill batch with accurate progress', async () => {
    const summary = analyzeLocalSkillBatchPreview([
      { folder: '/agents/alpha', status: 'ready', preview: makePreview('/agents/alpha', 'alpha') },
      { folder: '/agents/beta', status: 'ready', preview: makePreview('/agents/beta', 'beta') },
      { folder: '/agents/gamma', status: 'ready', preview: makePreview('/agents/gamma', 'gamma') },
    ])

    const calls: { path: string; agents: string | string[]; conflict: string }[] = []
    const started: [string, number, number][] = []
    const completed: [string, number, number][] = []

    const result = await runLocalSkillBatchInstall({
      items: summary.readyItems,
      agents: ['claude-code', 'codex'],
      importSkill: async (req) => {
        calls.push(req)
        const name = req.path.split('/').at(-1)!
        return { status: 'imported', skill: makeSkill(`local:${name}`, name, req.path) }
      },
      onItemStart: (folder, idx, total) => started.push([folder, idx, total]),
      onItemDone: (outcome, done, total) => completed.push([outcome.folder, done, total]),
    })

    expect(calls).toEqual([
      { path: '/agents/alpha', agents: ['claude-code', 'codex'], conflict: 'check' },
      { path: '/agents/beta', agents: ['claude-code', 'codex'], conflict: 'check' },
      { path: '/agents/gamma', agents: ['claude-code', 'codex'], conflict: 'check' },
    ])
    expect(started).toEqual([
      ['/agents/alpha', 0, 3],
      ['/agents/beta', 1, 3],
      ['/agents/gamma', 2, 3],
    ])
    expect(completed).toEqual([
      ['/agents/alpha', 1, 3],
      ['/agents/beta', 2, 3],
      ['/agents/gamma', 3, 3],
    ])
    expect(result.installedCount).toBe(3)
    expect(result.failedCount).toBe(0)
    expect(result.toastKind).toBe('all-installed')
  })

  it('handles single-skill batch cleanly without regression', async () => {
    const summary = analyzeLocalSkillBatchPreview([
      { folder: '/agents/only', status: 'ready', preview: makePreview('/agents/only', 'only') },
    ])

    const result = await runLocalSkillBatchInstall({
      items: summary.readyItems,
      agents: 'all',
      importSkill: async (req) => ({
        status: 'imported',
        skill: makeSkill('local:only', 'only', req.path),
      }),
    })

    expect(result.installedCount).toBe(1)
    expect(result.failedCount).toBe(0)
    expect(result.toastKind).toBe('all-installed')
  })

  it('renames intra-batch duplicates automatically so siblings never overwrite each other', async () => {
    const summary = analyzeLocalSkillBatchPreview([
      { folder: '/agents/a/dup', status: 'ready', preview: makePreview('/agents/a/dup', 'dup') },
      { folder: '/agents/b/dup', status: 'ready', preview: makePreview('/agents/b/dup', 'dup') },
      { folder: '/agents/c/dup', status: 'ready', preview: makePreview('/agents/c/dup', 'dup') },
    ])

    const taken = new Set<string>()
    const seenStrategies: ExternalSkillConflictStrategy[] = []

    const result = await runLocalSkillBatchInstall({
      items: summary.readyItems,
      agents: 'all',
      chosenStrategy: 'rename',
      importSkill: async (req) => {
        seenStrategies.push(req.conflict)
        let name = 'dup'
        if (taken.has(name)) {
          let n = 2
          while (taken.has(`dup-${n}`)) n++
          name = `dup-${n}`
        }
        taken.add(name)
        return { status: 'imported', skill: makeSkill(`local:${name}`, name, req.path) }
      },
    })

    expect(seenStrategies).toEqual(['rename', 'rename', 'rename'])
    expect(result.installedCount).toBe(3)
    expect(result.renamedCount).toBe(2)
    expect(
      result.outcomes.map((o) =>
        o.status === 'installed' ? [o.folder, o.installedName, o.renamed] : null,
      ),
    ).toEqual([
      ['/agents/a/dup', 'dup', false],
      ['/agents/b/dup', 'dup-2', true],
      ['/agents/c/dup', 'dup-3', true],
    ])
  })

  it('replaces pre-existing skill on first match and renames later intra-batch duplicate under replace', async () => {
    const summary = analyzeLocalSkillBatchPreview([
      {
        folder: '/agents/a/dup',
        status: 'ready',
        preview: makePreview('/agents/a/dup', 'dup', { conflictOrigin: '/old/dup' }),
      },
      {
        folder: '/agents/b/dup',
        status: 'ready',
        preview: makePreview('/agents/b/dup', 'dup', { conflictOrigin: '/old/dup' }),
      },
    ])

    const strategies: ExternalSkillConflictStrategy[] = []
    const result = await runLocalSkillBatchInstall({
      items: summary.readyItems,
      agents: 'all',
      chosenStrategy: 'replace',
      importSkill: async (req) => {
        strategies.push(req.conflict)
        if (req.conflict === 'replace') {
          return {
            status: 'imported',
            replacedId: 'local:existing-dup',
            skill: makeSkill('local:existing-dup', 'dup', req.path),
          }
        }
        return {
          status: 'imported',
          skill: makeSkill('local:dup-2', 'dup-2', req.path),
        }
      },
    })

    expect(strategies).toEqual(['replace', 'rename'])
    expect(result.installedCount).toBe(2)
    expect(result.replacedCount).toBe(1)
    expect(result.renamedCount).toBe(1)
  })

  it('continues installing remaining skills on partial failure and supports conflict retry', async () => {
    const summary = analyzeLocalSkillBatchPreview([
      { folder: '/agents/alpha', status: 'ready', preview: makePreview('/agents/alpha', 'alpha') },
      { folder: '/agents/beta', status: 'ready', preview: makePreview('/agents/beta', 'beta') },
      { folder: '/agents/gamma', status: 'ready', preview: makePreview('/agents/gamma', 'gamma') },
      { folder: '/agents/delta', status: 'ready', preview: makePreview('/agents/delta', 'delta') },
    ])

    const pass1 = await runLocalSkillBatchInstall({
      items: summary.readyItems,
      agents: 'all',
      importSkill: async (req): Promise<ExternalSkillImportResult> => {
        if (req.path === '/agents/beta') {
          throw new Error('EACCES: permission denied')
        }
        if (req.path === '/agents/gamma' && req.conflict === 'check') {
          return {
            status: 'conflict',
            existing: {
              id: 'local:existing-gamma',
              name: 'gamma',
              description: 'Existing gamma',
              origin: '/existing/gamma',
              skillMd: '',
            },
            incoming: {
              name: 'gamma',
              description: 'Incoming gamma',
              path: req.path,
              skillMd: '',
            },
          }
        }
        const name = req.path.split('/').at(-1)!
        return { status: 'imported', skill: makeSkill(`local:${name}`, name, req.path) }
      },
    })

    expect(pass1.installedCount).toBe(2)
    expect(pass1.failedCount).toBe(2)
    expect(pass1.conflictFailureCount).toBe(1)
    expect(pass1.toastKind).toBe('partial')
    expect(pass1.outcomes.map((o) => [o.folder, o.status])).toEqual([
      ['/agents/alpha', 'installed'],
      ['/agents/beta', 'failed'],
      ['/agents/gamma', 'failed'],
      ['/agents/delta', 'installed'],
    ])

    // Retry only failed items with 'replace' while remembering already-installed original names.
    const failedFolders = new Set(
      pass1.outcomes
        .filter(
          (o): o is Extract<LocalSkillBatchItemOutcome, { status: 'failed' }> =>
            o.status === 'failed',
        )
        .map((o) => o.folder),
    )
    const installedNames = new Set(
      pass1.outcomes
        .filter(
          (o): o is Extract<LocalSkillBatchItemOutcome, { status: 'installed' }> =>
            o.status === 'installed',
        )
        .map((o) => o.originalName),
    )
    const retryTargets = summary.readyItems.filter((item) => failedFolders.has(item.folder))

    const retryCalls: [string, ExternalSkillConflictStrategy][] = []
    const pass2 = await runLocalSkillBatchInstall({
      items: retryTargets,
      agents: 'all',
      chosenStrategy: 'replace',
      previouslyInstalledOriginalNames: installedNames,
      importSkill: async (req) => {
        retryCalls.push([req.path, req.conflict])
        const name = req.path.split('/').at(-1)!
        return {
          status: 'imported',
          ...(name === 'gamma' ? { replacedId: 'local:existing-gamma' } : {}),
          skill: makeSkill(`local:${name}`, name, req.path),
        }
      },
    })

    expect(retryCalls).toEqual([
      ['/agents/beta', 'replace'],
      ['/agents/gamma', 'replace'],
    ])
    expect(pass2.installedCount).toBe(2)
    expect(pass2.failedCount).toBe(0)
    expect(pass2.toastKind).toBe('all-installed')
  })

  it('reports all-failed when every skill in the batch fails', async () => {
    const summary = analyzeLocalSkillBatchPreview([
      { folder: '/agents/a', status: 'ready', preview: makePreview('/agents/a', 'a') },
      { folder: '/agents/b', status: 'ready', preview: makePreview('/agents/b', 'b') },
    ])

    const result = await runLocalSkillBatchInstall({
      items: summary.readyItems,
      agents: 'all',
      importSkill: async () => {
        throw new Error('Disk full')
      },
    })

    expect(result.installedCount).toBe(0)
    expect(result.failedCount).toBe(2)
    expect(result.toastKind).toBe('all-failed')
  })

  it('resolves conflict strategies defensively against sibling overwrites', () => {
    const installed = new Set(['alpha'])
    expect(
      resolveBatchItemConflictStrategy({
        chosenStrategy: 'replace',
        installedOriginalNames: installed,
        skillName: 'alpha',
      }),
    ).toBe('rename')
    expect(
      resolveBatchItemConflictStrategy({
        chosenStrategy: 'replace',
        installedOriginalNames: installed,
        skillName: 'beta',
      }),
    ).toBe('replace')
    expect(
      resolveBatchItemConflictStrategy({
        chosenStrategy: undefined,
        installedOriginalNames: installed,
        skillName: 'beta',
      }),
    ).toBe('check')
  })
})

describe('localPreview batch locale parity', () => {
  it('defines matching batch preview keys in en and zh-CN marketplace catalogs', () => {
    const enLocal = enMarketplace.skills.localPreview as Record<string, string>
    const zhLocal = zhMarketplace.skills.localPreview as Record<string, string>
    const requiredBaseKeys = [
      'title',
      'checking',
      'files',
      'batchTitle',
      'batchSubtitle',
      'checkingBatch',
      'batchSummary',
      'batchPreviewErrors',
      'itemFiles',
      'duplicateNameTag',
      'statusInstalling',
      'statusInstalled',
      'statusRenamed',
      'statusReplaced',
      'statusFailed',
      'batchConflictExisting',
      'batchConflictDuplicate',
      'batchConflictBoth',
      'installBatch',
      'installingBatch',
      'retryFailed',
      'batchInstalled',
      'batchPartial',
      'batchFailed',
      'unexpectedConflict',
      'installFailedGeneric',
    ]

    for (const key of requiredBaseKeys) {
      expect(Boolean(enLocal[key] || (enLocal[`${key}_one`] && enLocal[`${key}_other`]))).toBe(true)
      expect(typeof zhLocal[key]).toBe('string')
      expect(zhLocal[key]!.length).toBeGreaterThan(0)
    }
  })
})
