import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_TEMPLATE_MANIFEST, BOT_TEMPLATE_ROLE } from '@shared/bot-templates'
import { ROLE_TEMPLATE_MANIFEST } from '@shared/role-templates'
import { checkFolder } from '../marketplace/publish-check'
import { RolesService } from '../roles/service'
import { BotTemplateStore } from './templates'

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)

const SAMPLE_BOT_YAML = `format: 1
id: docs-helper
name: Docs Helper
description: Helps write and check documentation.
version: 1.0.0
identity:
  handle: docs-helper
  avatar:
    mode: preset
    preset: fox
    palette: sage
`

const SAMPLE_ROLE_MD = `---
format: 1
name: Docs Reviewer
description: Reviews technical documentation for clarity.
version: 1.0.0
agent: claude-code
skills:
  - docs-lint
---

Keep explanations crisp and check all links.
`

describe('BotTemplateStore, Marketplace RolesService, and publish-check precedence', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'kettu-templates-test-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('installs, lists, and removes cached Bot templates cleanly', async () => {
    const store = new BotTemplateStore(root)
    const outcome = await store.install(
      [
        { path: BOT_TEMPLATE_MANIFEST, bytes: utf8(SAMPLE_BOT_YAML) },
        { path: BOT_TEMPLATE_ROLE, bytes: utf8('Review docs carefully.\n') },
      ],
      {
        kind: 'marketplace',
        listingId: 'abcdefgh23',
        handle: 'kettu-labs',
        slug: 'docs-helper',
        version: '1.0.0',
      },
      { version: '1.0.0' },
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.template.id).toBe('abcdefgh23')
    expect(store.listingIds()).toEqual(['abcdefgh23'])

    const reloaded = await new BotTemplateStore(root).list()
    expect(reloaded).toHaveLength(1)
    expect(reloaded[0]!.name).toBe('Docs Helper')

    await store.remove('abcdefgh23')
    expect(await store.list()).toEqual([])
  })

  it('enforces user > marketplace > plugin precedence and supports toggle + uninstall on Marketplace roles', async () => {
    const pluginRoleFile = path.join(root, 'plugin-docs-reviewer.md')
    await writeFile(
      pluginRoleFile,
      '---\nname: Plugin Reviewer\ndescription: From plugin\n---\nPlugin body\n',
    )
    const roles = new RolesService({
      userDataPath: root,
      plugins: async () => [
        {
          pluginId: 'plug-1',
          pluginName: 'plug',
          plugin: 'Plug',
          name: 'docs-reviewer',
          description: 'From plugin',
          path: 'roles/docs-reviewer.md',
          file: pluginRoleFile,
        },
      ],
      kept: () => ({ skills: [], mcp: [] }),
      log: () => {},
    })

    // 1. Install Marketplace role with same slug `docs-reviewer`
    const installed = await roles.installMarket(
      [{ path: ROLE_TEMPLATE_MANIFEST, bytes: utf8(SAMPLE_ROLE_MD) }],
      {
        kind: 'marketplace',
        listingId: 'role123456',
        handle: 'kettu-labs',
        slug: 'docs-reviewer',
        version: '1.0.0',
      },
      { version: '1.0.0' },
    )
    expect(installed.ok).toBe(true)

    // Marketplace role beats plugin role when unqualified ref is resolved
    const marketWins = await roles.find('docs-reviewer')
    expect(marketWins?.instructions).toContain('Keep explanations crisp')

    // 2. Disable Marketplace role -> plugin role takes over, while listEditable still shows it disabled
    await roles.setMarketEnabled('role123456', false)
    const pluginWhileDisabled = await roles.find('docs-reviewer')
    expect(pluginWhileDisabled?.instructions).toContain('Plugin body')
    const editable = await roles.listEditable()
    const marketEditable = editable.find((r) => r.origin.kind === 'marketplace')
    expect(marketEditable?.enabled).toBe(false)

    // 3. Re-enable and add a user role with the same slug -> user role wins over marketplace!
    await roles.setMarketEnabled('role123456', true)
    await roles.save({
      slug: 'docs-reviewer',
      title: 'My Custom Reviewer',
      description: 'Mine',
      body: 'User body wins.',
    })
    const userWins = await roles.find('docs-reviewer')
    expect(userWins?.instructions).toBe('User body wins.')

    // 4. Uninstall Marketplace role cleanly
    await roles.uninstallMarket('role123456')
    expect(await roles.listMarket()).toEqual([])
  })

  it('classifies bot.yaml + ROLE.md as bot-template (never standalone role) and standalone ROLE.md as role', async () => {
    const botDir = path.join(root, 'bot-pkg')
    const roleDir = path.join(root, 'role-pkg')
    await import('node:fs/promises').then(async ({ mkdir }) => {
      await mkdir(botDir, { recursive: true })
      await mkdir(roleDir, { recursive: true })
    })
    await writeFile(path.join(botDir, BOT_TEMPLATE_MANIFEST), SAMPLE_BOT_YAML)
    await writeFile(path.join(botDir, BOT_TEMPLATE_ROLE), 'You are Docs Helper.\n')
    await writeFile(path.join(roleDir, ROLE_TEMPLATE_MANIFEST), SAMPLE_ROLE_MD)

    const botCheck = await checkFolder(botDir, '0.1.200')
    expect(botCheck.kind).toBe('bot-template')
    expect(botCheck.problems).toEqual([])
    expect(botCheck.name).toBe('Docs Helper')

    const roleCheck = await checkFolder(roleDir, '0.1.200')
    expect(roleCheck.kind).toBe('role')
    expect(roleCheck.problems).toEqual([])
    expect(roleCheck.name).toBe('Docs Reviewer')
  })
})
