import { describe, expect, it } from 'vitest'
import { MAX_SESSION_LINKS, sessionLinkReferenceOf } from '@shared/session-links'
import { HostError } from '../errors'
import type { SessionRecord } from '../storage'
import { addLink, dropLink, linkKeys, referenceFieldsOf, removeLink } from './links'
import { sessionPullRequests } from './pull-requests'

type Fields = Pick<SessionRecord, 'links' | 'dismissedReferences'>

const issue = 'https://github.com/KettuAI/Kettu/issues/11770'
const pull = 'https://github.com/KettuAI/Kettu/pull/14000'

describe('sessionLinkReferenceOf', () => {
  it('reads canonical links, schemeless links and owner/repo#number', () => {
    expect(sessionLinkReferenceOf(`${issue}#issuecomment-1`)?.url).toBe(issue)
    expect(sessionLinkReferenceOf(`${pull}/files`)?.url).toBe(pull)
    expect(sessionLinkReferenceOf('github.com/KettuAI/Kettu/issues/11770')?.url).toBe(issue)
    expect(sessionLinkReferenceOf('KettuAI/Kettu#011770')?.url).toBe(issue)
    expect(sessionLinkReferenceOf('KettuAI/Kettu#14000', 'pull')?.url).toBe(pull)
  })

  it('refuses what is no single issue or pull request', () => {
    expect(sessionLinkReferenceOf('https://github.com/KettuAI/Kettu/stacks/12')).toBeNull()
    expect(sessionLinkReferenceOf('https://example.com/KettuAI/Kettu/issues/1')).toBeNull()
    expect(sessionLinkReferenceOf('KettuAI/Kettu#0')).toBeNull()
    expect(sessionLinkReferenceOf('file:///etc/passwd')).toBeNull()
    expect(sessionLinkReferenceOf('')).toBeNull()
  })
})

describe('session links', () => {
  it('links a reference once and shows it again where it was detached', () => {
    const record: Fields = { dismissedReferences: [issue] }
    expect(addLink(record, issue, 'user', 5)).toBe(true)
    expect(record).toEqual({ links: [{ url: issue, at: 5, by: 'user' }] })
    expect(addLink(record, issue, 'agent', 6)).toBe(false)
    expect(addLink(record, issue.replace('KettuAI/Kettu', 'kettuai/kettu'), 'agent', 7)).toBe(false)
    expect(record.links).toEqual([{ url: issue, at: 5, by: 'user' }])
    expect(linkKeys(record)).toEqual(['kettuai/kettu#11770'])
  })

  it('corrects the kind of a link when the same number is linked under the other kind', () => {
    const asIssue = 'https://github.com/KettuAI/Kettu/issues/14000'
    const record: Fields = { links: [{ url: asIssue, at: 5, by: 'agent' }] }
    expect(addLink(record, pull, 'agent', 9)).toBe(true)
    expect(record).toEqual({ links: [{ url: pull, at: 5, by: 'agent' }] })
    expect(sessionPullRequests({ id: 's', ...record } as SessionRecord, null, null)).toHaveLength(1)
  })

  it('refuses a link when the list is full and leaves the record as it was', () => {
    const links = Array.from({ length: MAX_SESSION_LINKS }, (_, i) => ({
      url: `https://github.com/KettuAI/Kettu/issues/${i + 1}`,
      at: i,
      by: 'user' as const,
    }))
    const record: Fields = { links: [...links], dismissedReferences: [issue] }
    expect(() => addLink(record, issue, 'user', 99)).toThrow(HostError)
    expect(record).toEqual({ links, dismissedReferences: [issue] })
  })

  it('unlinks only what is linked, and hides it from what the session finds by itself', () => {
    const record: Fields = {}
    expect(removeLink(record, pull)).toBe(false)
    expect(record).toEqual({})
    addLink(record, pull, 'agent', 1)
    expect(removeLink(record, pull)).toBe(true)
    expect(record).toEqual({ dismissedReferences: [pull] })
  })

  it('drops a link by its key', () => {
    const record: Fields = { links: [{ url: issue, at: 1, by: 'user' }] }
    expect(dropLink(record, 'kettuai/kettu#1')).toBe(false)
    expect(dropLink(record, 'kettuai/kettu#11770')).toBe(true)
    expect(record).toEqual({})
  })

  it('reads stored links and lets a link win over a dismissal of the same reference', () => {
    expect(referenceFieldsOf(undefined, undefined)).toEqual({})
    expect(referenceFieldsOf(undefined, [issue, issue, 'nope'])).toEqual({
      dismissedReferences: [issue],
    })
    expect(
      referenceFieldsOf(
        [
          { url: issue, at: 1, by: 'user' },
          { url: issue.replace('KettuAI/Kettu', 'kettuai/kettu'), at: 2, by: 'user' },
          { url: pull, at: 3, by: 'someone' },
        ],
        [issue, pull],
      ),
    ).toEqual({ links: [{ url: issue, at: 1, by: 'user' }], dismissedReferences: [pull] })
  })
})

describe('sessionPullRequests with links', () => {
  const base = { id: 's', branch: 'feat/x' } as SessionRecord

  it('lists linked pull requests first, and the branch pull request only when none is linked', () => {
    const opened = 'https://github.com/KettuAI/Kettu/pull/1'
    const branchPr = 'https://github.com/KettuAI/Kettu/pull/2'
    const urls = (record: SessionRecord) =>
      sessionPullRequests(record, branchPr, null).map((ref) => ref.url)

    expect(urls({ ...base, pullRequests: [opened] })).toEqual([opened, branchPr])
    expect(
      urls({
        ...base,
        pullRequests: [opened],
        links: [
          { url: issue, at: 1, by: 'user' },
          { url: pull, at: 2, by: 'agent' },
        ],
      }),
    ).toEqual([pull, opened])
    expect(
      urls({
        ...base,
        pullRequests: [opened],
        links: [{ url: pull, at: 2, by: 'agent' }],
        dismissedReferences: [opened],
      }),
    ).toEqual([pull])
  })
})
