import { describe, expect, it, vi } from 'vitest'
import {
  COMMIT_AVATAR_RATE_LIMIT_BACKOFF_MS,
  COMMIT_AVATAR_REFUSAL_BACKOFF_MS,
  commitAuthorAvatarsArgs,
  createCommitAuthorAvatarResolver,
  mapCommitAuthorAvatars,
} from './commit-avatars'
import type { Exec, ExecResult } from './exec'
import { parseBranchGraphLog, parseCommitCoAuthors, parseCommitHeader } from './parse'

const REPO = { owner: 'octo', repo: 'atlas' }
const OID_1 = '1'.repeat(40)
const OID_2 = '2'.repeat(40)
const OID_3 = '3'.repeat(40)
const OID_4 = '4'.repeat(40)
const OID_5 = '5'.repeat(40)
const OID_6 = '6'.repeat(40)
const OID_7 = '7'.repeat(40)

function ok(stdout: string): ExecResult {
  return { code: 0, stdout, stderr: '', failure: null, message: '' }
}

function fail(stderr: string, stdout = '', code = 1): ExecResult {
  return { code, stdout, stderr, failure: null, message: stderr }
}

describe('parseCommitCoAuthors and commit message stripping', () => {
  it('extracts Co-authored-by trailers in order, drops author email and duplicates case-insensitively, and strips them from body', () => {
    const body = [
      'Lock the order row before writing the refund.',
      '',
      'Co-authored-by: Mia Zhou <Mia@Example.com>',
      'Co-Authored-By: Lin Chen <LIN@EXAMPLE.COM>',
      'co-authored-by: Sam Park <sam@example.com>',
      'Co-authored-by: Mia Duplicate <mia@example.com>',
      'Co-authored-by: "Kato, Yuki" <yuki@example.com>',
    ].join('\n')

    const parsed = parseCommitCoAuthors(body, 'lin@example.com')
    expect(parsed.coAuthors).toEqual([
      { name: 'Mia Zhou', email: 'Mia@Example.com' },
      { name: 'Sam Park', email: 'sam@example.com' },
      { name: 'Kato, Yuki', email: 'yuki@example.com' },
    ])
    expect(parsed.body).toBe('Lock the order row before writing the refund.')
  })

  it('keeps non-co-author trailers in the trailer block while removing only Co-authored-by lines', () => {
    const body = [
      'Keep refund idempotent.',
      '',
      'Reviewed-by: Noa Berg <noa@example.com>',
      'Co-authored-by: Mia Zhou <mia@example.com>',
      'Signed-off-by: Lin Chen <lin@example.com>',
    ].join('\n')

    const parsed = parseCommitCoAuthors(body, 'lin@example.com')
    expect(parsed.coAuthors).toEqual([{ name: 'Mia Zhou', email: 'mia@example.com' }])
    expect(parsed.body).toBe(
      [
        'Keep refund idempotent.',
        '',
        'Reviewed-by: Noa Berg <noa@example.com>',
        'Signed-off-by: Lin Chen <lin@example.com>',
      ].join('\n'),
    )
  })

  it('ignores Co-authored-by lines inside earlier paragraphs or non-trailer prose', () => {
    const body = [
      'Document how trailers work:',
      'Co-authored-by: Example Person <example@example.com>',
      'This sentence follows in the same paragraph.',
    ].join('\n')

    const parsed = parseCommitCoAuthors(body, 'lin@example.com')
    expect(parsed.coAuthors).toEqual([])
    expect(parsed.body).toBe(body)

    const earlierParagraph = [
      'Co-authored-by: Example Person <example@example.com>',
      '',
      'Regular closing paragraph without trailers.',
    ].join('\n')
    const parsedEarlier = parseCommitCoAuthors(earlierParagraph, 'lin@example.com')
    expect(parsedEarlier.coAuthors).toEqual([])
    expect(parsedEarlier.body).toBe(earlierParagraph)
  })

  it('handles commits whose body consists solely of Co-authored-by trailers and CRLF endings', () => {
    const rawHeader = [
      OID_1,
      OID_2,
      'Lin Chen',
      'lin@example.com',
      '1735000000',
      'feat(refund): lock order\r\n\r\nCo-authored-by: Mia Zhou <mia@example.com>\r\n',
    ].join('\0')

    const header = parseCommitHeader(rawHeader)
    expect(header).not.toBeNull()
    expect(header!.subject).toBe('feat(refund): lock order')
    expect(header!.body).toBe('')
    expect(header!.coAuthors).toEqual([{ name: 'Mia Zhou', email: 'mia@example.com' }])
  })

  it('parses co-authors from git log branch graph records with %b', () => {
    const rawLog =
      [
        OID_1,
        OID_2,
        'Lin Chen',
        'lin@example.com',
        '1735000000',
        'feat(refund): lock order',
        'Body text.\n\nCo-authored-by: Mia Zhou <mia@example.com>\nCo-authored-by: Sam Park <sam@example.com>\n',
      ].join('\0') + '\x1e'

    const entries = parseBranchGraphLog(rawLog)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.coAuthors).toEqual([
      { name: 'Mia Zhou', email: 'mia@example.com' },
      { name: 'Sam Park', email: 'sam@example.com' },
    ])
  })
})

describe('commitAuthorAvatarsArgs and mapCommitAuthorAvatars', () => {
  it('validates repo and OIDs and rejects untrusted avatar hosts', () => {
    expect(() => commitAuthorAvatarsArgs('../bad', 'atlas', [OID_1])).toThrow()
    expect(() => commitAuthorAvatarsArgs('octo', 'atlas', ['not-an-oid'])).toThrow()
    expect(() => commitAuthorAvatarsArgs('octo', 'atlas', [])).toThrow()

    const args = commitAuthorAvatarsArgs('octo', 'atlas', [OID_1])
    expect(args).toContain('--hostname')
    expect(args).toContain('github.com')
    expect(args).toContain(`o0=${OID_1}`)

    const outcome = mapCommitAuthorAvatars(
      {
        data: {
          repository: {
            c0: {
              authors: {
                nodes: [
                  {
                    email: 'Mia@Example.com',
                    user: { avatarUrl: 'https://avatars.githubusercontent.com/u/101?s=64&v=4' },
                  },
                  {
                    email: 'evil@example.com',
                    user: { avatarUrl: 'https://evil.example/avatar.png' },
                  },
                ],
              },
            },
          },
        },
      },
      [OID_1],
    )
    expect(outcome.kind).toBe('ok')
    if (outcome.kind === 'ok') {
      expect(outcome.byEmail.get('mia@example.com')).toBe(
        'https://avatars.githubusercontent.com/u/101?s=64&v=4',
      )
      expect(outcome.byEmail.get('evil@example.com')).toBeNull()
    }
  })
})

describe('createCommitAuthorAvatarResolver limits, caching, backoff, and privacy', () => {
  it('caches each e-mail once and deduplicates repeated or concurrent lookups', async () => {
    const exec = vi.fn<Exec>(async () =>
      ok(
        JSON.stringify({
          data: {
            repository: {
              c0: {
                authors: {
                  nodes: [
                    {
                      email: 'lin@example.com',
                      user: { avatarUrl: 'https://avatars.githubusercontent.com/u/1?s=64' },
                    },
                    {
                      email: 'mia@example.com',
                      user: { avatarUrl: 'https://avatars.githubusercontent.com/u/2?s=64' },
                    },
                  ],
                },
              },
            },
          },
        }),
      ),
    )

    const resolver = createCommitAuthorAvatarResolver({
      exec,
      ghReady: async () => true,
    })

    // Two concurrent lookups for the same addresses coalesce into a single gh call.
    const [first, second] = await Promise.all([
      resolver.lookup(REPO, '/repo', [
        { oid: OID_1, emails: ['Lin@Example.com', 'mia@example.com'] },
        { oid: OID_2, emails: ['lin@example.com'] },
      ]),
      resolver.lookup(REPO, '/repo', [{ oid: OID_1, emails: ['lin@example.com'] }]),
    ])

    expect(exec).toHaveBeenCalledTimes(1)
    expect(first).toEqual({
      'lin@example.com': 'https://avatars.githubusercontent.com/u/1?s=64',
      'mia@example.com': 'https://avatars.githubusercontent.com/u/2?s=64',
    })
    expect(second).toEqual({
      'lin@example.com': 'https://avatars.githubusercontent.com/u/1?s=64',
    })

    // Subsequent lookup hits cache and does not invoke gh again.
    const third = await resolver.lookup(REPO, '/repo', [
      { oid: OID_3, emails: ['mia@example.com', '12345+bot@users.noreply.github.com'] },
    ])
    expect(exec).toHaveBeenCalledTimes(1)
    expect(third).toEqual({
      'mia@example.com': 'https://avatars.githubusercontent.com/u/2?s=64',
    })
  })

  it('skips gh silently when gh is missing or signed out', async () => {
    const exec = vi.fn<Exec>()
    const logs: string[] = []
    const resolver = createCommitAuthorAvatarResolver({
      exec,
      ghReady: async () => false,
      log: (_level, message) => logs.push(message),
    })

    const result = await resolver.lookup(REPO, '/repo', [
      { oid: OID_1, emails: ['lin@example.com'] },
    ])
    expect(result).toEqual({})
    expect(exec).not.toHaveBeenCalled()
    expect(logs).toEqual([])
  })

  it('enforces concurrency limits across batches', async () => {
    let active = 0
    let maxSeen = 0
    const exec = vi.fn<Exec>(async () => {
      active++
      maxSeen = Math.max(maxSeen, active)
      await new Promise((resolve) => setTimeout(resolve, 15))
      active--
      return ok(JSON.stringify({ data: { repository: { c0: null, c1: null } } }))
    })

    const resolver = createCommitAuthorAvatarResolver({
      exec,
      ghReady: async () => true,
      maxConcurrent: 2,
      batchSize: 1,
    })

    await resolver.lookup(REPO, '/repo', [
      { oid: OID_1, emails: ['a@example.com'] },
      { oid: OID_2, emails: ['b@example.com'] },
      { oid: OID_3, emails: ['c@example.com'] },
      { oid: OID_4, emails: ['d@example.com'] },
      { oid: OID_5, emails: ['e@example.com'] },
      { oid: OID_6, emails: ['f@example.com'] },
    ])

    expect(exec).toHaveBeenCalledTimes(6)
    expect(maxSeen).toBeLessThanOrEqual(2)
  })

  it('pauses globally after a rate limit and per-repo after a refusal, without logging e-mails', async () => {
    let clock = 1_000_000
    const logs: string[] = []
    const exec = vi
      .fn<Exec>()
      .mockResolvedValueOnce(
        fail('gh: HTTP 429 API rate limit exceeded for secret-user@private.example'),
      )
      .mockResolvedValueOnce(
        fail('gh: HTTP 403 Resource not accessible by integration (secret-two@private.example)'),
      )
      .mockResolvedValueOnce(
        ok(
          JSON.stringify({
            data: {
              repository: {
                c0: {
                  authors: {
                    nodes: [
                      {
                        email: 'other@example.com',
                        user: { avatarUrl: 'https://avatars.githubusercontent.com/u/9?s=64' },
                      },
                    ],
                  },
                },
              },
            },
          }),
        ),
      )

    const resolver = createCommitAuthorAvatarResolver({
      exec,
      ghReady: async () => true,
      now: () => clock,
      log: (_level, message) => logs.push(message),
    })

    // First call hits 429 rate limit.
    expect(
      await resolver.lookup(REPO, '/repo', [
        { oid: OID_1, emails: ['secret-user@private.example'] },
      ]),
    ).toEqual({})
    expect(exec).toHaveBeenCalledTimes(1)

    // While paused, even another repository does not call gh.
    expect(
      await resolver.lookup({ owner: 'octo', repo: 'other' }, '/repo', [
        { oid: OID_2, emails: ['other@example.com'] },
      ]),
    ).toEqual({})
    expect(exec).toHaveBeenCalledTimes(1)

    // Advance past rate-limit cooldown; now a 403 refusal pauses only REPO.
    clock += COMMIT_AVATAR_RATE_LIMIT_BACKOFF_MS + 1
    expect(
      await resolver.lookup(REPO, '/repo', [
        { oid: OID_1, emails: ['secret-two@private.example'] },
      ]),
    ).toEqual({})
    expect(exec).toHaveBeenCalledTimes(2)

    // REPO stays paused.
    expect(
      await resolver.lookup(REPO, '/repo', [{ oid: OID_3, emails: ['third@example.com'] }]),
    ).toEqual({})
    expect(exec).toHaveBeenCalledTimes(2)

    // Another repository is not paused by REPO's refusal.
    expect(
      await resolver.lookup({ owner: 'octo', repo: 'other' }, '/repo', [
        { oid: OID_4, emails: ['other@example.com'] },
      ]),
    ).toEqual({ 'other@example.com': 'https://avatars.githubusercontent.com/u/9?s=64' })
    expect(exec).toHaveBeenCalledTimes(3)

    // Advance past refusal cooldown and confirm no e-mail address ever reached the logs.
    clock += COMMIT_AVATAR_REFUSAL_BACKOFF_MS + 1
    for (const line of logs) {
      expect(line).not.toContain('@')
      expect(line).not.toContain('secret')
    }
  })

  it('does not poison email cache when an unpushed commit is absent on GitHub', async () => {
    const exec = vi
      .fn<Exec>()
      .mockResolvedValueOnce(ok(JSON.stringify({ data: { repository: { c0: null } } })))
      .mockResolvedValueOnce(
        ok(
          JSON.stringify({
            data: {
              repository: {
                c0: {
                  authors: {
                    nodes: [
                      {
                        email: 'lin@example.com',
                        user: { avatarUrl: 'https://avatars.githubusercontent.com/u/77?s=64' },
                      },
                    ],
                  },
                },
              },
            },
          }),
        ),
      )

    const resolver = createCommitAuthorAvatarResolver({
      exec,
      ghReady: async () => true,
    })

    // Unpushed OID_1 returns object: null -> omitted (not cached as null).
    expect(
      await resolver.lookup(REPO, '/repo', [{ oid: OID_1, emails: ['lin@example.com'] }]),
    ).toEqual({})
    // Re-asking for the same missing OID_1 does not re-query GitHub.
    expect(
      await resolver.lookup(REPO, '/repo', [{ oid: OID_1, emails: ['lin@example.com'] }]),
    ).toEqual({})
    expect(exec).toHaveBeenCalledTimes(1)

    // Later asking with a pushed OID_7 by the same author resolves cleanly.
    expect(
      await resolver.lookup(REPO, '/repo', [{ oid: OID_7, emails: ['lin@example.com'] }]),
    ).toEqual({ 'lin@example.com': 'https://avatars.githubusercontent.com/u/77?s=64' })
    expect(exec).toHaveBeenCalledTimes(2)
  })
})
