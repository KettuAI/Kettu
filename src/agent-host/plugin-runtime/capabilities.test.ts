import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import en from '@shared/locales/en/marketplace.json'
import zh from '@shared/locales/zh-CN/marketplace.json'
import { PLUGIN_EVENT_PERMISSIONS } from '@shared/plugin-events'
import { HOST_METHODS_CLOSED, HOST_METHODS_OPEN, type ClosedReason } from '@shared/plugin-exposure'
import { toolPermissions } from '@shared/plugin-tools'
import { PERMISSION_TABLE, PLUGIN_PERMISSIONS, isPluginPermission } from '@shared/plugins'
import { createPluginDomains, type PluginHostParts } from '../host/plugin-domains'
import type { CallPermission } from './call'
import { createPluginApi, type PluginApiDeps } from './functions'

const FOLDER = path.resolve(import.meta.dirname, '../../../packages/plugin-api')

/** Every call of the plugin API, by name. Nothing here runs one, so nothing behind them is needed. */
function calls(): Record<string, CallPermission> {
  const parts = (): PluginHostParts => {
    throw new Error('No call runs here')
  }
  const own = { setting: null, secret: null, storage: {}, setStatus: null }
  const api = createPluginApi({
    locale: () => 'en',
    colorMode: () => null,
    sessions: {},
    own,
    channels: {},
    domains: createPluginDomains(parts).calls,
  } as unknown as PluginApiDeps)
  return Object.fromEntries(
    Object.entries(api)
      .map(([name, call]): [string, CallPermission] => [name, call.permission])
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  )
}

const texts = (text: string) => {
  const of = (catalog: typeof en | typeof zh) =>
    (catalog.plugin.permission as Record<string, { name: string; description: string }>)[text]!
  return {
    title: { en: of(en).name, 'zh-CN': of(zh).name },
    description: { en: of(en).description, 'zh-CN': of(zh).description },
  }
}

describe('what a plugin may ask for', () => {
  // The file the developer docs, the plugin template and the Marketplace's checks read. After a
  // change to the table, a call or an event, write it again with `pnpm vitest run -u` on this file.
  it('is what packages/plugin-api/capabilities.json says', async () => {
    const permissions = PLUGIN_PERMISSIONS.map((permission) => {
      const row = PERMISSION_TABLE[permission]
      return { permission, risk: row.risk, ...texts(row.text) }
    })
    const network = (permission: string, text: string) => ({
      permission,
      risk: 'normal',
      ...texts(text),
    })
    const capabilities = {
      apiVersion: 1,
      permissions: [
        ...permissions,
        network('network:<domain>', 'network'),
        network('network:*.<domain>', 'networkSubdomains'),
      ],
      calls: calls(),
      events: PLUGIN_EVENT_PERMISSIONS,
    }
    await expect(`${JSON.stringify(capabilities, null, 2)}\n`).toMatchFileSnapshot(
      path.join(FOLDER, 'capabilities.json'),
    )
  })

  it('is what the plugin API types let a manifest ask for', async () => {
    const types = await readFile(path.join(FOLDER, 'index.d.ts'), 'utf8')
    const block = types.split('export type PluginPermission =')[1]!.split('\n\n')[0]!
    const typed = [...block.matchAll(/'([^']+)'/g)].map((match) => match[1]!)
    expect(typed.sort()).toEqual([...PLUGIN_PERMISSIONS].sort())
  })

  it('has something behind every permission a manifest may name', () => {
    // These work outside the script's calls and events, add to what a call takes or returns, or are
    // what one of the tools behind `tools.call` needs.
    const elsewhere = [
      'tools',
      'desktop.control',
      'network.custom',
      'network:*',
      'files.anywhere',
      'projects.paths',
      ...toolPermissions(),
    ]
    const used = new Set([
      ...Object.values(calls()).flat(),
      ...Object.values(PLUGIN_EVENT_PERMISSIONS).flat(),
      ...elsewhere,
    ])
    expect(PLUGIN_PERMISSIONS.filter((permission) => !used.has(permission))).toEqual([])
  })

  it('refuses a permission nothing uses yet', () => {
    for (const [permission, row] of Object.entries(PERMISSION_TABLE)) {
      expect(isPluginPermission(permission), permission).toBe(!('pending' in row))
    }
  })
})

describe('what the host does for its clients', () => {
  it('is placed once: open under one permission, or closed for one reason', () => {
    const placed = [
      ...Object.values(HOST_METHODS_OPEN).flat(),
      ...Object.values(HOST_METHODS_CLOSED).flat(),
    ]
    expect(placed.filter((method, index) => placed.indexOf(method) !== index)).toEqual([])
  })

  it('keeps sign-ins, answers only the user gives and what plugins may do closed', () => {
    const closed = (reason: ClosedReason): readonly string[] => HOST_METHODS_CLOSED[reason]
    expect(closed('credentials')).toEqual(
      expect.arrayContaining(['agents.setApiKey', 'providers.setKey', 'market.keys']),
    )
    expect(closed('trust')).toEqual(
      expect.arrayContaining(['workflows.approve', 'market.reportCommunity', 'fileAccess.probe']),
    )
    expect(closed('safety')).toEqual(
      expect.arrayContaining(['plugins.install', 'plugins.setSetting', 'plugins.setEnabled']),
    )
  })
})
