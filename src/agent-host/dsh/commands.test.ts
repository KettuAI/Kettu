// DeepSeek Harness slash command listing, query routing, and filesystem/catalog skill discovery.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  catalogSkillsFromEvent,
  commandList,
  DSH_QUERY_MIN_VERSION,
  parseQueryCommand,
  queryContentBlocks,
  scanDshSkills,
  supportsDshQuery,
} from './commands'
import type { SessionEvent } from './protocol'

describe('dsh commandList', () => {
  it('lists DSH SDK-supported built-in commands with hints and omits unsupported web commands', () => {
    const commands = commandList()
    expect(commands.map((command) => command.name)).toEqual([
      'compact',
      'plan',
      'goal',
      'permission',
    ])
    for (const command of commands) {
      expect(command.description.length).toBeGreaterThan(0)
      expect(command.kind).toBeUndefined()
      expect(command.source).toBeUndefined()
    }
    expect(commands.find((c) => c.name === 'compact')?.inputHint).toBeUndefined()
    expect(commands.find((c) => c.name === 'plan')?.inputHint).toBeTruthy()
    expect(commands.find((c) => c.name === 'goal')?.inputHint).toBeTruthy()
    expect(commands.find((c) => c.name === 'permission')?.inputHint).toBeTruthy()
  })

  it('merges disk and runtime catalog skills, deduplicates, and honors nonUserInvocable', () => {
    const commands = commandList(
      [
        { name: 'compact', description: 'Shadowed by built-in' },
        { name: 'lint', description: 'Disk lint skill' },
      ],
      [
        { name: 'lint', description: 'Catalog lint skill' },
        { name: 'dsh-doc', description: 'DeepSeek Harness docs' },
        { name: 'internal-only', description: 'Hidden from slash menu' },
      ],
      new Set(['internal-only']),
    )

    expect(commands.map((c) => c.name)).toEqual([
      'compact',
      'plan',
      'goal',
      'permission',
      'lint',
      'dsh-doc',
    ])
    expect(commands.find((c) => c.name === 'compact')?.kind).toBeUndefined()
    expect(commands.find((c) => c.name === 'lint')).toEqual({
      name: 'lint',
      description: 'Disk lint skill',
      kind: 'skill',
    })
    expect(commands.find((c) => c.name === 'dsh-doc')).toEqual({
      name: 'dsh-doc',
      description: 'DeepSeek Harness docs',
      kind: 'skill',
    })
  })

  it('omits session/query built-ins when includeBuiltins is false while retaining skills', () => {
    const commands = commandList(
      [
        { name: 'plan', description: 'Custom plan skill' },
        { name: 'deploy', description: 'Deploy service' },
      ],
      [{ name: 'dsh-doc', description: 'DeepSeek Harness docs' }],
      new Set(),
      false,
    )
    expect(commands).toEqual([
      { name: 'plan', description: 'Custom plan skill', kind: 'skill' },
      { name: 'deploy', description: 'Deploy service', kind: 'skill' },
      { name: 'dsh-doc', description: 'DeepSeek Harness docs', kind: 'skill' },
    ])
  })

  it('checks DeepSeek Harness version support for session/query', () => {
    expect(DSH_QUERY_MIN_VERSION).toBe('0.2.2-alpha.3')
    expect(supportsDshQuery('0.1.7-rc.2')).toBe(false)
    expect(supportsDshQuery('0.2.0-rc.2')).toBe(false)
    expect(supportsDshQuery('0.2.1-rc.5')).toBe(false)
    expect(supportsDshQuery('0.2.2-alpha.2')).toBe(false)
    expect(supportsDshQuery('v0.2.1-rc.5')).toBe(false)

    expect(supportsDshQuery('0.2.2-alpha.3')).toBe(true)
    expect(supportsDshQuery('0.2.2-rc.1')).toBe(true)
    expect(supportsDshQuery('0.2.2-rc.5')).toBe(true)
    expect(supportsDshQuery('0.3.0-rc.4')).toBe(true)
    expect(supportsDshQuery('v0.3.0-rc.4')).toBe(true)
    expect(supportsDshQuery('0.4.0-rc.1')).toBe(true)
    expect(supportsDshQuery('v0.4.0-rc.1')).toBe(true)
    expect(supportsDshQuery(null)).toBe(true)
    expect(supportsDshQuery(undefined)).toBe(true)
    expect(supportsDshQuery('custom-build')).toBe(true)
  })
})

describe('dsh parseQueryCommand and queryContentBlocks', () => {
  it('matches the exact commands DSH SDK session/query dispatches', () => {
    expect(parseQueryCommand([{ type: 'text', text: '/compact' }])).toBe('compact')
    expect(parseQueryCommand([{ type: 'text', text: '  /compact  ' }])).toBe('compact')
    expect(parseQueryCommand([{ type: 'text', text: '/\u538b\u7f29' }])).toBe('compact')
    expect(parseQueryCommand([{ type: 'text', text: '/compact extra' }])).toBeNull()
    expect(
      parseQueryCommand([
        { type: 'text', text: '/compact' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
      ]),
    ).toBeNull()

    expect(parseQueryCommand([{ type: 'text', text: '/permission read-only' }])).toBe('permission')
    expect(parseQueryCommand([{ type: 'text', text: '/\u6743\u9650 workspace-write' }])).toBe(
      'permission',
    )
    expect(parseQueryCommand([{ type: 'text', text: '/permission' }])).toBeNull()

    expect(parseQueryCommand([{ type: 'text', text: '/plan' }])).toBe('plan')
    expect(parseQueryCommand([{ type: 'text', text: '/plan off' }])).toBe('plan')
    expect(
      parseQueryCommand([
        { type: 'text', text: '/plan design this' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
      ]),
    ).toBe('plan')
    expect(parseQueryCommand([{ type: 'text', text: '/\u8ba1\u5212' }])).toBe('plan')

    expect(parseQueryCommand([{ type: 'text', text: '/goal' }])).toBe('goal')
    expect(parseQueryCommand([{ type: 'text', text: '/goal clear' }])).toBe('goal')
    expect(parseQueryCommand([{ type: 'text', text: '/\u76ee\u6807 ship v2' }])).toBe('goal')

    expect(parseQueryCommand([{ type: 'text', text: '/feedback nice' }])).toBeNull()
    expect(parseQueryCommand([{ type: 'text', text: '/export' }])).toBeNull()
    expect(parseQueryCommand([{ type: 'text', text: '/my-skill do work' }])).toBeNull()
    expect(parseQueryCommand([{ type: 'text', text: 'hello' }])).toBeNull()
  })

  it('collapses multiple text blocks into one leading text block ahead of images', () => {
    expect(
      queryContentBlocks([
        { type: 'text', text: '/plan fix bug' },
        { type: 'image', data: 'IMG1', mimeType: 'image/png' },
        { type: 'text', text: '@/repo/a.ts' },
      ]),
    ).toEqual([
      { type: 'text', text: '/plan fix bug\n@/repo/a.ts' },
      { type: 'image', data: 'IMG1', mimeType: 'image/png' },
    ])
  })
})

describe('dsh catalogSkillsFromEvent', () => {
  it('extracts valid entries from skill-catalog user/message events and ignores other events', () => {
    const event: SessionEvent = {
      type: 'user/message',
      seq: 1,
      time: 1_000,
      data: {
        id: 'm1',
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>...</system-reminder>' }],
        source: {
          kind: 'skill-catalog',
          form: 'catalog',
          entries: [
            { name: 'dsh-doc', description: 'DeepSeek   Harness\n  docs' },
            { name: 'INVALID NAME', description: 'ignored' },
            { name: 'pdf', description: 'Read PDF files' },
            { name: 'pdf', description: 'Duplicate ignored' },
          ],
        },
      },
    }
    expect(catalogSkillsFromEvent(event)).toEqual([
      { name: 'dsh-doc', description: 'DeepSeek Harness docs' },
      { name: 'pdf', description: 'Read PDF files' },
    ])

    expect(
      catalogSkillsFromEvent({
        type: 'user/message',
        seq: 2,
        time: 1_001,
        data: { id: 'm2', role: 'user', content: [], source: { kind: 'user' } },
      }),
    ).toBeNull()
  })
})

describe('dsh scanDshSkills', () => {
  const tempDirs: string[] = []

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function writeSkill(
    filePath: string,
    name: string,
    description: string,
    extra = '',
  ): Promise<void> {
    await mkdir(path.dirname(filePath), { recursive: true })
    await writeFile(
      filePath,
      `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n# ${name}\n`,
      'utf8',
    )
  }

  it('discovers skills from project and user roots in DSH precedence order and respects user-invocable', async () => {
    const root = await makeTempDir('kettu-dsh-skills-')
    const repo = path.join(root, 'repo')
    const nested = path.join(repo, 'packages', 'app')
    const dshHome = path.join(root, 'dsh-home')
    const agentsHome = path.join(root, 'agents-home')
    await mkdir(path.join(repo, '.git'), { recursive: true })
    await mkdir(nested, { recursive: true })

    // Project .dsh/skills (highest precedence)
    await writeSkill(
      path.join(repo, '.dsh', 'skills', 'deploy', 'SKILL.md'),
      'deploy',
      'Project DSH deploy',
    )
    // Project .agents/skills (lower than .dsh/skills, flat .md also supported)
    await writeSkill(
      path.join(repo, '.agents', 'skills', 'deploy', 'SKILL.md'),
      'deploy',
      'Project agents deploy (shadowed)',
    )
    await writeSkill(
      path.join(repo, '.agents', 'skills', 'review.md'),
      'review',
      'Flat markdown review skill',
    )
    // User $DSH_HOME/skills (skips .system)
    await writeSkill(
      path.join(dshHome, 'skills', '.system', 'hidden', 'SKILL.md'),
      'hidden-sys',
      'System skill skipped',
    )
    await writeSkill(
      path.join(dshHome, 'skills', 'user-dsh', 'SKILL.md'),
      'user-dsh',
      'User DSH skill',
    )
    await writeSkill(
      path.join(dshHome, 'skills', 'model-only', 'SKILL.md'),
      'model-only',
      'Disabled for user slash invocation',
      'user-invocable: false\n',
    )
    // User $DSH_AGENTS_HOME/skills
    await writeSkill(
      path.join(agentsHome, 'skills', 'shared-skill', 'SKILL.md'),
      'shared-skill',
      'Shared user agent skill',
    )

    const result = await scanDshSkills(nested, {
      HOME: root,
      DSH_HOME: dshHome,
      DSH_AGENTS_HOME: agentsHome,
    })

    expect(result.skills).toEqual([
      { name: 'deploy', description: 'Project DSH deploy' },
      { name: 'review', description: 'Flat markdown review skill' },
      { name: 'user-dsh', description: 'User DSH skill' },
      { name: 'shared-skill', description: 'Shared user agent skill' },
    ])
    expect(result.nonUserInvocable).toEqual(new Set(['model-only']))
  })
})
