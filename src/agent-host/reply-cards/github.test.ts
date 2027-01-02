import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { tarball } from '../testing/tarball'
import { extractGithubCardFiles } from './github'

const cardEntries = (prefix: string, id = 'gantt', page = '<div></div>') => [
  {
    name: `${prefix}card.json`,
    data: JSON.stringify({
      format: 1,
      id,
      version: '1.0.0',
      name: 'Gantt',
      description: 'Shows a schedule',
      use: 'plans tasks with dates',
      columns: ['Task', 'Start', 'End'],
    }),
  },
  { name: `${prefix}card.html`, data: page },
  {
    name: `${prefix}sample.md`,
    data: `\`\`\`ui ${id}\n| Task | Start | End |\n|---|---|---|\n| Ship | Mon | Fri |\n\`\`\`\n`,
  },
]

function fakeFetch(gz: Buffer): typeof fetch {
  return async () => new Response(new Uint8Array(gz), { status: 200 })
}

describe('extractGithubCardFiles', () => {
  it('extracts and validates a card from a GitHub subfolder URL', async () => {
    const gz = gzipSync(tarball(cardEntries('repo-main/cards/gantt/')))
    const res = await extractGithubCardFiles(
      'https://github.com/acme/cards/tree/main/cards/gantt',
      fakeFetch(gz),
    )
    expect(res.manifest.id).toBe('gantt')
    expect(res.url).toBe('https://github.com/acme/cards/tree/main/cards/gantt')
    expect(res.files.map((f) => f.path).sort()).toEqual(['card.html', 'card.json', 'sample.md'])
  })

  it('discovers a single nested card folder when given a repository root URL', async () => {
    const gz = gzipSync(tarball(cardEntries('repo-main/gantt/')))
    const res = await extractGithubCardFiles('https://github.com/acme/cards', fakeFetch(gz))
    expect(res.manifest.id).toBe('gantt')
    expect(res.url).toBe('https://github.com/acme/cards/tree/HEAD/gantt')
  })

  it('refuses repositories with multiple cards when no subfolder is named', async () => {
    const gz = gzipSync(
      tarball([...cardEntries('repo-main/a/', 'alpha'), ...cardEntries('repo-main/b/', 'beta')]),
    )
    await expect(
      extractGithubCardFiles('https://github.com/acme/cards', fakeFetch(gz)),
    ).rejects.toThrow(/contains 2 cards/)
  })

  it('rejects non-GitHub URLs, symlinks, and cards that fail offline validation', async () => {
    await expect(
      extractGithubCardFiles('https://gitlab.com/acme/cards', fakeFetch(Buffer.alloc(0))),
    ).rejects.toThrow(/valid GitHub/)

    const withLink = gzipSync(
      tarball([
        ...cardEntries('repo-main/'),
        { name: 'repo-main/assets/x.png', type: '2', link: '/etc/passwd' },
      ]),
    )
    await expect(
      extractGithubCardFiles('https://github.com/acme/card', fakeFetch(withLink)),
    ).rejects.toThrow()

    const online = gzipSync(
      tarball(cardEntries('repo-main/', 'gantt', '<script src="https://evil.test/x.js"></script>')),
    )
    await expect(
      extractGithubCardFiles('https://github.com/acme/card', fakeFetch(online)),
    ).rejects.toThrow(/Card validation failed/)

    // Depth 6 (assets + 5 subfolders) passes; depth 7 (assets + 6 subfolders) is rejected
    const depth6 = gzipSync(
      tarball([
        ...cardEntries('repo-main/'),
        { name: 'repo-main/assets/d1/d2/d3/d4/d5/dot.png', data: 'dot' },
      ]),
    )
    await expect(
      extractGithubCardFiles('https://github.com/acme/card', fakeFetch(depth6)),
    ).resolves.toMatchObject({ manifest: { id: 'gantt' } })

    const depth7 = gzipSync(
      tarball([
        ...cardEntries('repo-main/'),
        { name: 'repo-main/assets/d1/d2/d3/d4/d5/d6/dot.png', data: 'dot' },
      ]),
    )
    await expect(
      extractGithubCardFiles('https://github.com/acme/card', fakeFetch(depth7)),
    ).rejects.toThrow(/nested too deep/)
  })

  it('ignores .DS_Store and Thumbs.db before counting card limits and deduplicates repeated card.json entries', async () => {
    // 3 core files + 17 assets = 20 files (at CARD_LIMITS.files), plus large .DS_Store and Thumbs.db
    const maxAssets = Array.from({ length: 17 }, (_, i) => ({
      name: `repo-main/assets/a${i}.png`,
      data: 'dot',
    }))
    const withJunkAtLimit = gzipSync(
      tarball([
        ...cardEntries('repo-main/'),
        ...maxAssets,
        { name: 'repo-main/.DS_Store', data: 'x'.repeat(200 * 1024) },
        { name: 'repo-main/assets/Thumbs.db', data: 'y'.repeat(100 * 1024) },
      ]),
    )
    const clean = await extractGithubCardFiles(
      'https://github.com/acme/card',
      fakeFetch(withJunkAtLimit),
    )
    expect(clean.files).toHaveLength(20)
    expect(clean.files.some((f) => /ds_store|thumbs\.db/i.test(f.path))).toBe(false)

    // Duplicate card.json tar header for the same single card folder does not trigger multi-card rejection
    const base = cardEntries('repo-main/gantt/')
    const dupManifest = gzipSync(tarball([base[0]!, ...base]))
    const discovered = await extractGithubCardFiles(
      'https://github.com/acme/cards',
      fakeFetch(dupManifest),
    )
    expect(discovered.manifest.id).toBe('gantt')
    expect(discovered.url).toBe('https://github.com/acme/cards/tree/HEAD/gantt')
  })
})
