import { describe, expect, it } from 'vitest'
import { PLUGIN_SLOT_LIMITS } from '@shared/plugin-slots'
import type { PluginViewDecl } from '@shared/plugin-views'
import type { PackageFile } from './package'
import { readPackage } from './package'
import { parseSlots, withIcons } from './slots'

const VIEWS: PluginViewDecl[] = [
  { id: 'board', kind: 'list', title: { en: 'Board' } },
  { id: 'about', kind: 'detail', title: { en: 'About' }, page: true },
]
const page = { slot: 'sidebar.page', id: 'board', title: 'Board', view: 'board' }
const action = { slot: 'message.action', id: 'sum', title: 'Sum up' }

const OWN = { views: VIEWS, tools: ['lookup'], permissions: ['tools', 'sessions.summary'] }

function read(value: unknown, stored = false, own = OWN) {
  const warnings: string[] = []
  return { slots: parseSlots(value, 'slots', own, warnings, stored), warnings }
}

describe('the slots of a manifest', () => {
  it('reads entries of every slot from one list, in their order', () => {
    const { slots, warnings } = read([
      { ...page, title: { en: 'Board', 'zh-CN': '看板' }, icon: 'list' },
      { ...action, description: 'In one line', when: { from: ['agent'], on: ['selection'] } },
      { slot: 'artifact.action', id: 'send', title: 'Send', when: { types: ['document'] } },
      { slot: 'browser.action', id: 'clip', title: 'Clip', when: { hosts: ['*.example.com'] } },
    ])
    expect(warnings).toEqual([])
    expect(slots.map(({ slot, id }) => `${slot} ${id}`)).toEqual([
      'sidebar.page board',
      'message.action sum',
      'artifact.action send',
      'browser.action clip',
    ])
    expect(slots[0]).toMatchObject({ icon: 'list', view: 'board', title: { 'zh-CN': '看板' } })
    expect(slots[1]!.when).toEqual({ from: ['agent'], on: ['selection'] })
  })

  it('passes over a slot, a condition and an icon it does not know, and says so', () => {
    const { slots, warnings } = read([
      { slot: 'later.slot', id: 'later', title: 7 },
      { ...action, icon: 'no-such-icon', when: { mood: ['good'], from: ['user'] }, extra: 1 },
    ])
    expect(slots).toEqual([
      { slot: 'message.action', id: 'sum', title: { en: 'Sum up' }, when: { from: ['user'] } },
    ])
    expect(warnings).toHaveLength(4)
    expect(warnings[0]).toContain('later.slot')
  })

  it.each([
    ['a list that is not one', { slot: 'message.action' }],
    ['an entry that is not one', ['message.action']],
    ['an entry without a slot', [{ id: 'a', title: 'A' }]],
    ['an id that is not one', [{ ...action, id: 'Sum Up' }]],
    ['an id of a property every object has', [{ ...action, id: '__proto__' }]],
    ['two entries of one id', [action, { ...page, id: 'sum' }]],
    ['an entry without a title', [{ slot: 'message.action', id: 'a' }]],
    ['an empty title', [{ ...action, title: '  ' }]],
    ['a title that is too long', [{ ...action, title: 'x'.repeat(61) }]],
    ['a page without its view', [{ ...page, view: undefined }]],
    ['a page with a view that is not declared', [{ ...page, view: 'nope' }]],
    ['a page with a view of the plugin’s own page', [{ ...page, view: 'about' }]],
    ['a condition without values', [{ ...action, when: { from: [] } }]],
    ['a condition with a value that is not text', [{ ...action, when: { from: [{}] } }]],
    [
      'a host that is an address',
      [{ slot: 'browser.action', id: 'a', title: 'A', when: { hosts: ['https://example.com/x'] } }],
    ],
    [
      'a host that covers everything',
      [{ slot: 'browser.action', id: 'a', title: 'A', when: { hosts: ['*'] } }],
    ],
  ])('refuses %s', (_, value) => {
    expect(() => read(value)).toThrow()
  })

  it('keeps what an entry says it takes, as it is matched later', () => {
    const { slots, warnings } = read([
      { slot: 'menu.item', id: 'menu', title: 'M', when: { in: ['session', 'message'] } },
      {
        slot: 'thread.tool-card',
        id: 'card',
        title: 'C',
        view: 'board',
        when: { tools: ['lookup'] },
      },
      {
        slot: 'file.preview',
        id: 'csv',
        title: 'P',
        view: 'board',
        when: { extensions: ['.csv'] },
      },
      { slot: 'code.fence', id: 'dot', title: 'D', view: 'board', when: { languages: ['dot'] } },
      { slot: 'statusbar.item', id: 'line', title: 'L', view: 'board', of: 'csv' },
    ])
    expect(warnings).toEqual([])
    expect(slots.map((entry) => entry.when)).toEqual([
      { in: ['session', 'message'] },
      { tools: ['lookup'] },
      { extensions: ['csv'] },
      { languages: ['dot'] },
      undefined,
    ])
    expect(slots[4]).toMatchObject({ view: 'board', of: 'csv' })
  })

  it('passes over an entry for a menu only a later Kettu has', () => {
    const entry = { slot: 'menu.item', id: 'menu', title: 'M' }
    expect(read([{ ...entry, when: { in: ['later'] } }]).slots).toEqual([])
    const both = read([{ ...entry, when: { in: ['later', 'project'] } }])
    expect(both.slots[0]!.when).toEqual({ in: ['project'] })
    expect(both.warnings).toHaveLength(1)
  })

  it.each([
    ['a card for a tool that is not the plugin’s', 'thread.tool-card', { tools: ['Bash'] }],
    ['a card for every tool', 'thread.tool-card', undefined],
    ['a preview for every file', 'file.preview', undefined],
    ['a preview for every type', 'file.preview', { types: ['*/*'] }],
    ['a preview for a path', 'file.preview', { extensions: ['../csv'] }],
    ['a drawing of every code block', 'code.fence', {}],
    ['an item for no menu', 'menu.item', undefined],
  ])('refuses %s', (_, slot, when) => {
    expect(() => read([{ slot, id: 'a', title: 'A', view: 'board', when }])).toThrow()
  })

  it('refuses an item in a session’s menu without the permission to see sessions', () => {
    const entry = [{ slot: 'menu.item', id: 'a', title: 'A', when: { in: ['session'] } }]
    expect(read(entry).slots).toHaveLength(1)
    expect(() => read(entry, false, { ...OWN, permissions: [] })).toThrow('sessions.summary')
  })

  it('takes a kind of notification only with the permission to show one', () => {
    const entry = [{ slot: 'notice.kind', id: 'a', title: 'A', view: 'board', of: 'b' }]
    const own = { ...OWN, permissions: ['system.notify'] }
    expect(read(entry, false, own)).toEqual({
      slots: [{ slot: 'notice.kind', id: 'a', title: { en: 'A' } }],
      warnings: [expect.stringContaining('view'), expect.stringContaining('of')],
    })
    expect(() => read(entry)).toThrow('system.notify')
  })

  it('refuses another way to an entry it does not declare', () => {
    expect(() => read([{ ...action, of: 'nope' }])).toThrow()
    expect(() => read([{ ...action, of: 'sum' }])).toThrow()
  })

  it('passes over an entry that is another way to one passed over, and what leads to it', () => {
    const { slots, warnings } = read([
      { ...action, id: 'third', of: 'second' },
      { slot: 'later.slot', id: 'door', title: 'Door' },
      { slot: 'menu.item', id: 'menu', title: 'M', when: { in: ['later'] } },
      { ...action, id: 'second', of: 'door' },
      { ...action, id: 'fourth', of: 'menu' },
      { ...action, of: 'board' },
      page,
    ])
    expect(slots.map(({ id }) => id)).toEqual(['sum', 'board'])
    for (const [id, of] of [
      ['second', 'door'],
      ['third', 'second'],
      ['fourth', 'menu'],
    ]) {
      expect(warnings.filter((text) => text.includes(id!) && text.includes(of!))).toHaveLength(1)
    }
    // What was kept reads the same from the file.
    expect(read(slots, true).slots).toEqual(slots)
  })

  it('leaves out only the entries that no longer read of what is stored', () => {
    const stored = [
      { ...action, id: 'lost', of: 'door' },
      { ...action, id: 'after', of: 'lost' },
      { ...action, id: 'untitled', title: 7 },
      { ...page, id: 'gone', view: 'nope' },
      'not an entry',
      { ...page, title: { en: 'Board' } },
    ]
    expect(read(stored, true).slots.map(({ id }) => id)).toEqual(['board'])
  })

  it('takes as many entries as a plugin may have, and no more', () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_, n) => ({ ...action, id: `a${n}` }))
    const { entries } = PLUGIN_SLOT_LIMITS
    expect(read(many(entries)).slots).toHaveLength(entries)
    expect(() => read(many(entries + 1))).toThrow('slots')
    expect(read(many(entries + 1), true).slots).toHaveLength(entries)
  })

  it('reads what is stored again, and drops a drawing that was changed since', () => {
    const icon = { viewBox: '0 0 24 24', shapes: [{ tag: 'path', attrs: { d: 'M4 4h16' } }] }
    expect(read([{ ...action, icon }], true).slots[0]!.icon).toEqual(icon)
    const bad = { ...icon, shapes: [{ tag: 'script', attrs: { href: 'https://example.com' } }] }
    expect(read([{ ...action, icon: bad }], true).slots[0]).not.toHaveProperty('icon')
    // A file's path is only read from a package.
    expect(read([{ ...action, icon: './icon.svg' }], true).slots[0]).not.toHaveProperty('iconFile')
  })
})

const file = (path: string, text: string): PackageFile => ({
  path,
  data: Buffer.from(text),
  mode: 0o644,
})
const ICON = '<svg viewBox="0 0 24 24" stroke="currentColor"><path d="M4 4h16"/></svg>'

describe('an entry’s own icon', () => {
  const entry = (icon: string) => read([{ ...action, icon }]).slots

  it('is the drawing of its file, and nothing of a file that is not only a drawing', () => {
    const warnings: string[] = []
    const icons = [file('art/icon.svg', ICON), file('art/run.svg', '<svg onload="x()"/>')]
    expect(withIcons(entry('./art/icon.svg'), icons, warnings)[0]!.icon).toMatchObject({
      viewBox: '0 0 24 24',
      shapes: [{ tag: 'path', attrs: { d: 'M4 4h16' } }],
    })
    expect(warnings).toEqual([])
    expect(withIcons(entry('./art/run.svg'), icons, warnings)[0]).not.toHaveProperty('icon')
    expect(withIcons(entry('./art/none.svg'), icons, warnings)[0]).not.toHaveProperty('icon')
    expect(warnings).toHaveLength(2)
  })

  it('is never read from outside the package', () => {
    for (const path of ['../icon.svg', '/etc/icon.svg', './a/../../icon.svg', 'C:\\icon.svg']) {
      const { slots, warnings } = read([{ ...action, icon: path }])
      expect(slots[0], path).not.toHaveProperty('iconFile')
      expect(warnings, path).toHaveLength(1)
    }
  })

  it('comes with the package, whose folder for it is not reported as unknown', () => {
    const manifest = {
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: 'board',
      extensions: {
        'sh.kettu': {
          format: 1,
          api: 1,
          script: './sh.kettu/main.js',
          slots: [{ ...action, icon: './art/icon.svg' }],
        },
      },
    }
    const files = [
      file('plugin.json', JSON.stringify(manifest)),
      file('sh.kettu/main.js', ''),
      file('art/icon.svg', ICON),
    ]
    const { contents } = readPackage(files, '0.3.0')
    expect(contents.slots?.[0]).toMatchObject({ id: 'sum', icon: { viewBox: '0 0 24 24' } })
    expect(contents.warnings).toEqual([])
  })

  it('needs a script to answer it', () => {
    const manifest = {
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: 'board',
      extensions: { 'sh.kettu': { format: 1, slots: [action] } },
    }
    expect(() => readPackage([file('plugin.json', JSON.stringify(manifest))], '0.3.0')).toThrow()
  })
})
