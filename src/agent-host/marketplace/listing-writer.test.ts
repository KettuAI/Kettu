import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanCategory, cleanReadme, listingContext } from './listing-writer'

const request = {
  task: 'category' as const,
  path: '/home/me/skill',
  name: 'pr-description',
  description: 'Write PR descriptions.',
  categories: ['development', 'documents'],
}

describe('cleanCategory', () => {
  it('keeps only a category of the list it was given', () => {
    const reply = ['```json', JSON.stringify({ category: 'development' }), '```'].join('\n')
    expect(cleanCategory(reply, request)).toEqual({ category: 'development', readme: null })
  })

  it('refuses a category outside the list, one that is no slug, and a reply that is not JSON', () => {
    expect(() => cleanCategory(JSON.stringify({ category: 'hacking' }), request)).toThrow()
    expect(() => cleanCategory(JSON.stringify({ category: 1 }), request)).toThrow()
    expect(() => cleanCategory('Sure! Here it is.', request)).toThrow()
  })
})

describe('cleanReadme', () => {
  it('takes the fenced Markdown and refuses an empty reply', () => {
    expect(cleanReadme('```markdown\n#### 它能做什么\n\n\n\n写描述。\n```').readme).toBe(
      '#### 它能做什么\n\n写描述。',
    )
    expect(() => cleanReadme('```markdown\n\n```')).toThrow()
  })
})

describe('listingContext', () => {
  let dir = ''
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('reads the folder’s describing files and never follows a link out of it', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kettu-listing-'))
    const outside = path.join(dir, 'outside')
    await mkdir(path.join(dir, 'skill'))
    await writeFile(outside, 'secret')
    await writeFile(path.join(dir, 'skill', 'SKILL.md'), '---\nname: pr\n---\nWrite PRs.')
    await symlink(outside, path.join(dir, 'skill', 'README.md'))
    const text = await listingContext(path.join(dir, 'skill'))
    expect(text).toContain('<file name="SKILL.md">')
    expect(text).not.toContain('secret')
  })
})
