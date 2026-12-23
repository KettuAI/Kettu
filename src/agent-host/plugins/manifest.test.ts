import { describe, expect, it } from 'vitest'
import { botChannelMode } from '@shared/plugin-bot-channels'
import { settingDescription, settingTitle } from '@shared/plugins'
import { parseBotChannels, parseManifest } from './manifest'

const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
const manifest = (fields: Record<string, unknown>): string =>
  JSON.stringify({ $schema: SCHEMA, name: 'review-kit', ...fields })
const kettu = (entry: Record<string, unknown>): string =>
  manifest({ extensions: { 'sh.kettu': { format: 1, ...entry } } })
const read = (text: string) => parseManifest(text, '0.3.0')
/** A page of the plugin's own, and the view that stands in for it. */
const OWN = {
  id: 'own',
  kind: 'custom',
  title: 'Own',
  entry: './sh.kettu/ui/index.html',
  fallback: 'plain',
}
const PLAIN = { id: 'plain', kind: 'list', title: 'Plain' }

describe('plugin.json', () => {
  it('reads a minimal manifest, without an entry of Kettu', () => {
    expect(read(manifest({}))).toMatchObject({
      spec: '1.0.0',
      name: 'review-kit',
      version: null,
      kettu: null,
      warnings: [],
    })
  })

  it('reports an unknown top-level field and ignores it', () => {
    const parsed = read(manifest({ version: '1.2.0', hooks: { run: 'rm -rf /' } }))
    expect(parsed.version).toBe('1.2.0')
    expect(parsed.warnings).toHaveLength(1)
    expect(parsed.warnings[0]).toContain('hooks')
  })

  it('reports extensions that are not an object and goes on', () => {
    expect(read(manifest({ extensions: [] })).warnings).toHaveLength(1)
  })

  it('never reads another client namespace', () => {
    expect(read(manifest({ extensions: { 'com.example': { format: 'x' } } })).kettu).toBeNull()
  })

  it.each([
    ['text that is not JSON', '{'],
    ['an array', '[]'],
    ['no $schema', JSON.stringify({ name: 'a' })],
    ['a format version Kettu does not read', JSON.stringify({ $schema: 'x', name: 'a' })],
    ['no name', JSON.stringify({ $schema: SCHEMA })],
    ['an uppercase name', manifest({ name: 'Review' })],
    ['a name with two hyphens in a row', manifest({ name: 'a--b' })],
    ['a version that is not a string', manifest({ version: 1 })],
    ['an author with an unknown field', manifest({ author: { name: 'B', twitter: 'b' } })],
    ['keywords that are not strings', manifest({ keywords: [1] })],
    ['an entry of Kettu that is not an object', manifest({ extensions: { 'sh.kettu': 1 } })],
  ])('refuses %s', (_, text) => {
    expect(() => read(text)).toThrowError(expect.objectContaining({ code: 'invalid_params' }))
  })

  it('reads the 1.1.0 display name, which 1.0.0 does not have', () => {
    const next = SCHEMA.replace('1.0.0', '1.1.0')
    expect(read(manifest({ $schema: next, displayName: 'Review kit' })).displayName).toBe(
      'Review kit',
    )
    const old = read(manifest({ displayName: 'Review kit' }))
    expect(old.displayName).toBeNull()
    expect(old.warnings).toHaveLength(1)
  })
})

describe('the sh.kettu entry', () => {
  it('reads the format, versions, texts, settings, script and permissions', () => {
    const parsed = read(
      kettu({
        kettu: '>=0.2.0',
        title: { en: 'Review kit', 'zh-CN': 'Review kit' },
        description: 'Reviews.',
        settings: [
          { key: 'strict', type: 'boolean', title: 'Strict', default: true },
          {
            key: 'tone',
            type: 'select',
            title: 'Tone',
            options: [{ value: 'kind', title: 'Kind' }],
          },
        ],
        views: [{ id: 'issues', kind: 'list', title: 'Issues', icon: 'bug' }],
        script: './sh.kettu/main.js',
        api: 1,
        permissions: ['network:api.example.com', 'tools', 'tools'],
      }),
    )
    expect(parsed.kettu).toMatchObject({
      kettu: '>=0.2.0',
      titles: { en: 'Review kit' },
      descriptions: { en: 'Reviews.' },
      script: 'sh.kettu/main.js',
      api: 1,
      permissions: ['network:api.example.com', 'tools'],
    })
    expect(parsed.kettu?.settings).toHaveLength(2)
    expect(parsed.kettu?.views).toEqual([
      { id: 'issues', kind: 'list', title: { en: 'Issues' }, icon: 'bug' },
    ])
  })

  it('accepts usage.read when declared in permissions and omits it by default', () => {
    const withPerm = read(
      kettu({
        script: './sh.kettu/main.js',
        api: 1,
        permissions: ['usage.read', 'usage.read'],
      }),
    )
    expect(withPerm.kettu?.permissions).toEqual(['usage.read'])

    const withoutPerm = read(
      kettu({
        script: './sh.kettu/main.js',
        api: 1,
      }),
    )
    expect(withoutPerm.kettu?.permissions).toEqual([])
  })

  it('accepts projects.add when declared in permissions and deduplicates duplicates', () => {
    const withPerm = read(
      kettu({
        script: './sh.kettu/main.js',
        api: 1,
        permissions: ['projects.add', 'projects.add'],
      }),
    )
    expect(withPerm.kettu?.permissions).toEqual(['projects.add'])
  })

  it('reads views of every kind, with titles by language', () => {
    const parsed = read(
      kettu({
        script: './main.js',
        api: 1,
        views: ['list', 'detail', 'form', 'actions'].map((kind) => ({
          id: `my-${kind}`,
          kind,
          title: { en: 'A', 'zh-CN': '甲' },
          description: 'About it',
        })),
      }),
    )
    expect(parsed.kettu?.views.map((view) => view.kind)).toEqual([
      'list',
      'detail',
      'form',
      'actions',
    ])
    expect(parsed.kettu?.views[0]).toMatchObject({
      title: { en: 'A', 'zh-CN': '甲' },
      description: { en: 'About it' },
    })
  })

  it('passes over a view field and an icon a later Kettu may add, with a warning', () => {
    const parsed = read(
      kettu({
        script: './main.js',
        api: 1,
        views: [{ id: 'a', kind: 'list', title: 'A', icon: 'unicorn', badge: 'new' }],
      }),
    )
    expect(parsed.kettu?.views).toEqual([{ id: 'a', kind: 'list', title: { en: 'A' } }])
    expect(parsed.warnings).toHaveLength(2)
  })

  it('reads which views are panes and the actions Search lists', () => {
    const parsed = read(
      kettu({
        script: './main.js',
        api: 1,
        views: [
          { id: 'issues', kind: 'list', title: 'Issues', pane: true },
          { id: 'issue', kind: 'detail', title: 'Issue', pane: false },
          { id: 'label', kind: 'form', title: 'Label' },
        ],
        actions: [
          {
            id: 'show-issues',
            title: { en: 'Show issues', 'zh-CN': '查看问题' },
            description: 'Opens them',
            icon: 'list',
          },
          { id: 'create', title: 'Create an issue' },
        ],
      }),
    )
    expect(parsed.kettu?.views.map((view) => view.pane)).toEqual([true, undefined, undefined])
    expect(parsed.kettu?.actions).toEqual([
      {
        id: 'show-issues',
        title: { en: 'Show issues', 'zh-CN': '查看问题' },
        description: { en: 'Opens them' },
        icon: 'list',
      },
      { id: 'create', title: { en: 'Create an issue' } },
    ])
    expect(parsed.warnings).toEqual([])
  })

  it('passes over an action field and an icon a later Kettu may add, with a warning', () => {
    const parsed = read(
      kettu({
        script: './main.js',
        api: 1,
        actions: [{ id: 'a', title: 'A', icon: 'unicorn', keys: 'mod+k' }],
      }),
    )
    expect(parsed.kettu?.actions).toEqual([{ id: 'a', title: { en: 'A' } }])
    expect(parsed.warnings).toHaveLength(2)
  })

  it('reads which settings are required, on a text or a secret', () => {
    const parsed = read(
      kettu({
        settings: [
          { key: 'webhook', type: 'string', title: 'Webhook address', required: true },
          { key: 'token', type: 'secret', title: 'Token', required: true },
          { key: 'keyword', type: 'string', title: 'Keyword', required: false },
        ],
      }),
    )
    expect(parsed.kettu?.settings.map((setting) => setting.required)).toEqual([
      true,
      true,
      undefined,
    ])
    expect(parsed.warnings).toEqual([])
  })

  it('passes over a setting field a later Kettu may add, with a warning', () => {
    const parsed = read(
      kettu({ settings: [{ key: 'a', type: 'string', title: 'A', placeholder: 'https://' }] }),
    )
    expect(parsed.kettu?.settings).toEqual([{ key: 'a', type: 'string', title: 'A' }])
    expect(parsed.warnings).toEqual([expect.stringContaining('placeholder')])
  })

  it('reads localized titles, descriptions, and select option labels on sh.kettu settings while keeping plain strings compatible', () => {
    const parsed = read(
      kettu({
        settings: [
          {
            key: 'endpoint',
            type: 'url',
            title: { en: 'Server URL', 'zh-CN': '服务器地址' },
            description: { en: 'Base endpoint URL.', 'zh-CN': '基础接口地址。' },
            required: true,
          },
          {
            key: 'mode',
            type: 'select',
            title: { en: 'Sync mode', 'zh-CN': '同步模式' },
            default: 'auto',
            options: [
              { value: 'auto', title: { en: 'Automatic', 'zh-CN': '自动' } },
              { value: 'manual', title: 'Manual' },
            ],
          },
          {
            key: 'legacy',
            type: 'boolean',
            title: 'Legacy toggle',
            description: 'Plain string description.',
          },
        ],
      }),
    )
    expect(parsed.warnings).toEqual([])
    const list = parsed.kettu!.settings
    expect(list).toHaveLength(3)
    expect(list[0]).toEqual({
      key: 'endpoint',
      type: 'url',
      title: 'Server URL',
      titles: { en: 'Server URL', 'zh-CN': '服务器地址' },
      description: 'Base endpoint URL.',
      descriptions: { en: 'Base endpoint URL.', 'zh-CN': '基础接口地址。' },
      required: true,
    })
    expect(settingTitle(list[0]!, 'zh-CN')).toBe('服务器地址')
    expect(settingTitle(list[0]!, 'en')).toBe('Server URL')
    expect(settingTitle(list[0]!, 'ja')).toBe('Server URL')
    expect(settingDescription(list[0]!, 'zh-CN')).toBe('基础接口地址。')
    expect(settingDescription(list[0]!, 'en')).toBe('Base endpoint URL.')

    expect(settingTitle(list[1]!, 'zh-CN')).toBe('同步模式')
    expect(settingTitle(list[1]!.options![0]!, 'zh-CN')).toBe('自动')
    expect(settingTitle(list[1]!.options![0]!, 'en')).toBe('Automatic')
    expect(settingTitle(list[1]!.options![1]!, 'zh-CN')).toBe('Manual')

    expect(list[2]).toEqual({
      key: 'legacy',
      type: 'boolean',
      title: 'Legacy toggle',
      description: 'Plain string description.',
    })
    expect(settingTitle(list[2]!, 'zh-CN')).toBe('Legacy toggle')
    expect(settingDescription(list[2]!, 'zh-CN')).toBe('Plain string description.')
  })

  it('reads a page of the plugin’s own and the view that stands in for it', () => {
    const { views } = read(kettu({ script: './m.js', api: 1, views: [OWN, PLAIN] })).kettu!
    expect(views).toEqual([
      { ...OWN, title: { en: 'Own' } },
      { ...PLAIN, title: { en: 'Plain' } },
    ])
  })

  it('reads which views are drawn on the plugin page alone', () => {
    const parsed = read(
      kettu({
        script: './main.js',
        api: 1,
        views: [
          { id: 'status', kind: 'detail', title: 'Status', page: true },
          { id: 'test', kind: 'actions', title: 'Test', page: false },
          { id: 'list', kind: 'list', title: 'List', pane: true },
        ],
      }),
    )
    expect(parsed.kettu?.views.map((view) => [view.page, view.pane])).toEqual([
      [true, undefined],
      [undefined, undefined],
      [undefined, true],
    ])
    expect(parsed.warnings).toEqual([])
  })

  it('reads the events that wake the script, only those whose permission it asks for', () => {
    const parsed = read(
      kettu({
        permissions: ['sessions.summary', 'requests.check'],
        events: [
          'session.turnEnded',
          'session.turnEnded',
          'session.permissionRequested',
          'session.beforeSend',
          'session.fromTheFuture',
        ],
      }),
    )
    expect(parsed.kettu?.events).toEqual(['session.turnEnded', 'session.permissionRequested'])
    expect(parsed.warnings).toHaveLength(2)
    expect(parsed.warnings[0]).toContain('prompt.attach')
    expect(parsed.warnings[1]).toContain('session.fromTheFuture')
  })

  describe('tools', () => {
    const script = { script: './main.js', api: 1, permissions: ['tools'] }
    const lookup = {
      name: 'lookup',
      description: 'Looks a word up.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', enum: ['a', 'b'] },
          n: { type: 'integer', minimum: 1 },
        },
        required: ['query'],
      },
    }

    it('are read with the arguments each takes, closed to any other', () => {
      const parsed = read(kettu({ ...script, tools: [lookup] }))
      expect(parsed.kettu?.tools).toEqual([
        {
          name: 'lookup',
          description: 'Looks a word up.',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string', enum: ['a', 'b'] },
              n: { type: 'integer', minimum: 1 },
            },
            required: ['query'],
            additionalProperties: false,
          },
        },
      ])
    })

    it('are left out, and said so, without the permission', () => {
      const parsed = read(kettu({ script: './main.js', api: 1, tools: [lookup] }))
      expect(parsed.kettu?.tools).toEqual([])
      expect(parsed.warnings).toHaveLength(1)
      expect(parsed.warnings[0]).toContain('tools')
    })

    it.each([
      ['without a script', { permissions: ['tools'], tools: [lookup] }],
      ['with a name that is not a name', { ...script, tools: [{ ...lookup, name: 'Look-up' }] }],
      ['named twice', { ...script, tools: [lookup, lookup] }],
      ['with no description', { ...script, tools: [{ ...lookup, description: ' ' }] }],
      [
        'with an argument of a type it does not take',
        {
          ...script,
          tools: [
            { ...lookup, inputSchema: { type: 'object', properties: { a: { type: 'array' } } } },
          ],
        },
      ],
      [
        'that allows other arguments',
        {
          ...script,
          tools: [{ ...lookup, inputSchema: { type: 'object', additionalProperties: true } }],
        },
      ],
      [
        'that requires an argument it does not have',
        { ...script, tools: [{ ...lookup, inputSchema: { type: 'object', required: ['x'] } }] },
      ],
    ])('are refused %s', (_, entry) => {
      expect(() => read(kettu(entry))).toThrowError(
        expect.objectContaining({ code: 'invalid_params' }),
      )
    })
  })

  it('refuses events that are not a list of names', () => {
    expect(() => read(kettu({ events: 'session.turnEnded' }))).toThrowError(
      expect.objectContaining({ code: 'invalid_params' }),
    )
    expect(() => read(kettu({ events: [1] }))).toThrowError(
      expect.objectContaining({ code: 'invalid_params' }),
    )
  })

  it('passes over a field a later version of the format added', () => {
    const parsed = read(kettu({ bots: [] }))
    expect(parsed.kettu).not.toBeNull()
    expect(parsed.warnings[0]).toContain('bots')
  })

  it('refuses a format version it does not read, saying which', () => {
    expect(() => read(manifest({ extensions: { 'sh.kettu': { format: 2 } } }))).toThrowError(
      /version 2/,
    )
  })

  it('reads the notification channels, by language, and reports a field it does not know', () => {
    const parsed = read(
      kettu({
        script: './m.js',
        api: 1,
        channels: [
          {
            id: 'team-chat',
            title: { en: 'Team chat', 'zh-CN': '团队聊天' },
            description: { en: 'Posts to the team' },
            color: 'red',
          },
        ],
      }),
    )
    expect(parsed.kettu?.channels).toEqual([
      {
        id: 'team-chat',
        title: { en: 'Team chat', 'zh-CN': '团队聊天' },
        description: { en: 'Posts to the team' },
      },
    ])
    expect(parsed.warnings).toHaveLength(1)
    expect(parsed.warnings[0]).toContain('color')
  })

  it('refuses a package for another Kettu version, saying both', () => {
    expect(() => read(kettu({ kettu: '>=9.0.0' }))).toThrowError(/>=9\.0\.0.*0\.3\.0/)
  })

  it.each([
    ['no format', manifest({ extensions: { 'sh.kettu': {} } })],
    ['a range that is not semver', kettu({ kettu: 'soon' })],
    ['a permission outside the list', kettu({ permissions: ['files.everything'] })],
    ['a network permission without a domain', kettu({ permissions: ['network:*'] })],
    ['a network permission for an address', kettu({ permissions: ['network:http://a.b/c'] })],
    ['a script outside the package', kettu({ script: './../main.js', api: 1 })],
    ['a script by an absolute path', kettu({ script: '/tmp/main.js', api: 1 })],
    ['a script without a plugin API version', kettu({ script: './main.js' })],
    ['a plugin API version it does not have', kettu({ script: './main.js', api: 7 })],
    ['a setting without a title', kettu({ settings: [{ key: 'a', type: 'string' }] })],
    [
      'two settings with one key',
      kettu({ settings: [1, 2].map(() => ({ key: 'a', type: 'string', title: 'A' })) }),
    ],
    [
      'a secret with a default',
      kettu({ settings: [{ key: 'a', type: 'secret', title: 'A', default: 'x' }] }),
    ],
    ['views that are not objects', kettu({ script: './m.js', api: 1, views: ['panel'] })],
    [
      'a view of a kind it does not draw',
      kettu({ script: './m.js', api: 1, views: [{ id: 'a', kind: 'panel', title: 'A' }] }),
    ],
    [
      'a view without a title',
      kettu({ script: './m.js', api: 1, views: [{ id: 'a', kind: 'list' }] }),
    ],
    [
      'a view whose id is not an id',
      kettu({ script: './m.js', api: 1, views: [{ id: 'A b', kind: 'list', title: 'A' }] }),
    ],
    [
      'two views with one id',
      kettu({
        script: './m.js',
        api: 1,
        views: [1, 2].map(() => ({ id: 'a', kind: 'list', title: 'A' })),
      }),
    ],
    [
      'views without a script to give them data',
      kettu({ views: [{ id: 'a', kind: 'list', title: 'A' }] }),
    ],
    ...(
      [
        ['without an entry', { entry: undefined }],
        ['whose page is outside its folder', { entry: './sh.kettu/main.html' }],
        ['whose page leaves its folder', { entry: './sh.kettu/ui/../x.html' }],
        ['whose page is no HTML', { entry: './sh.kettu/ui/app.js' }],
        ['without a view for the apps that do not draw it', { fallback: undefined }],
        ['that names a view it does not have', { fallback: 'none' }],
        ['that names itself', { fallback: 'own' }],
      ] as const
    ).map(([what, given]): [string, string] => [
      `a page of its own ${what}`,
      kettu({ script: './m.js', api: 1, views: [{ ...OWN, ...given }, PLAIN] }),
    ]),
    [
      'a pane flag that is not a boolean',
      kettu({
        script: './m.js',
        api: 1,
        views: [{ id: 'a', kind: 'list', title: 'A', pane: 'yes' }],
      }),
    ],
    [
      'a page flag that is not a boolean',
      kettu({
        script: './m.js',
        api: 1,
        views: [{ id: 'a', kind: 'list', title: 'A', page: 1 }],
      }),
    ],
    [
      'a view that is both a pane and on the plugin page',
      kettu({
        script: './m.js',
        api: 1,
        views: [{ id: 'a', kind: 'list', title: 'A', pane: true, page: true }],
      }),
    ],
    [
      'a required flag that is not a boolean',
      kettu({ settings: [{ key: 'a', type: 'string', title: 'A', required: 'yes' }] }),
    ],
    [
      'a required switch, which always has a value',
      kettu({ settings: [{ key: 'a', type: 'boolean', title: 'A', required: true }] }),
    ],
    [
      'a required choice, which always has a value',
      kettu({
        settings: [
          {
            key: 'a',
            type: 'select',
            title: 'A',
            options: [{ value: 'x', title: 'X' }],
            required: true,
          },
        ],
      }),
    ],
    ['actions that are not objects', kettu({ script: './m.js', api: 1, actions: ['run'] })],
    ['an action without a title', kettu({ script: './m.js', api: 1, actions: [{ id: 'a' }] })],
    [
      'an action whose id is not an id',
      kettu({ script: './m.js', api: 1, actions: [{ id: 'a b', title: 'A' }] }),
    ],
    [
      'two actions with one id',
      kettu({
        script: './m.js',
        api: 1,
        actions: [1, 2].map(() => ({ id: 'a', title: 'A' })),
      }),
    ],
    [
      'an action title past its limit',
      kettu({ script: './m.js', api: 1, actions: [{ id: 'a', title: 'x'.repeat(61) }] }),
    ],
    ['actions without a script to run them', kettu({ actions: [{ id: 'a', title: 'A' }] })],
    ['a channel without a title', kettu({ script: './m.js', api: 1, channels: [{ id: 'a' }] })],
    [
      'a channel whose id is not an id',
      kettu({ script: './m.js', api: 1, channels: [{ id: 'A b', title: 'A' }] }),
    ],
    [
      'two channels with one id',
      kettu({
        script: './m.js',
        api: 1,
        channels: [1, 2].map(() => ({ id: 'a', title: { en: 'A' } })),
      }),
    ],
    [
      'channels without a script to tell them the notices',
      kettu({ channels: [{ id: 'a', title: { en: 'A' } }] }),
    ],
  ])('refuses %s', (_, text) => {
    expect(() => read(text)).toThrowError(expect.objectContaining({ code: 'invalid_params' }))
  })
})

describe('mention sources and kinds of link', () => {
  const base = { script: './m.js', api: 1 }
  const source = { id: 'issues', title: { en: 'Issues', 'zh-CN': '问题' }, icon: 'bug' }
  const link = { id: 'issue', patterns: ['https://tracker.example.com/issues/{key}'], icon: 'bug' }
  const withLink = (patterns: unknown[]) =>
    kettu({
      ...base,
      permissions: ['network:tracker.example.com'],
      links: [{ id: 'issue', patterns }],
    })

  it('reads a source and a kind of link, with the permissions they rest on', () => {
    const parsed = read(
      kettu({
        ...base,
        permissions: ['prompt.attach', 'network:tracker.example.com'],
        mentions: [source],
        links: [link],
      }),
    )
    expect(parsed.warnings).toEqual([])
    expect(parsed.kettu?.mentions).toEqual([
      { id: 'issues', title: { en: 'Issues', 'zh-CN': '问题' }, icon: 'bug' },
    ])
    expect(parsed.kettu?.links).toEqual([
      { id: 'issue', patterns: ['https://tracker.example.com/issues/{key}'], icon: 'bug' },
    ])
  })

  it('leaves the sources out, with a warning, when the entry cannot attach to a message', () => {
    const parsed = read(kettu({ ...base, mentions: [source] }))
    expect(parsed.kettu?.mentions).toEqual([])
    expect(parsed.warnings).toHaveLength(1)
  })

  it('passes over a field and an icon a later Kettu may add, with a warning', () => {
    const parsed = read(
      kettu({
        ...base,
        permissions: ['prompt.attach', 'network:tracker.example.com'],
        mentions: [{ id: 'a', title: 'A', icon: 'unicorn', group: 'x' }],
        links: [{ ...link, badge: 'new' }],
      }),
    )
    expect(parsed.kettu?.mentions).toEqual([{ id: 'a', title: { en: 'A' } }])
    expect(parsed.kettu?.links).toHaveLength(1)
    expect(parsed.warnings).toHaveLength(3)
  })

  it('takes a pattern on a host a wildcard permission covers, and not one it does not', () => {
    const wide = kettu({
      ...base,
      permissions: ['network:*.example.com'],
      links: [{ id: 'issue', patterns: ['https://*.example.com/issues/{key}'] }],
    })
    expect(read(wide).kettu?.links).toHaveLength(1)
    const narrow = kettu({
      ...base,
      permissions: ['network:tracker.example.com'],
      links: [{ id: 'issue', patterns: ['https://*.example.com/issues/{key}'] }],
    })
    expect(() => read(narrow)).toThrowError(expect.objectContaining({ code: 'invalid_params' }))
  })

  it.each([
    [
      'sources that are not a list',
      kettu({ ...base, permissions: ['prompt.attach'], mentions: 1 }),
    ],
    [
      'a source whose id is not an id',
      kettu({
        ...base,
        permissions: ['prompt.attach'],
        mentions: [{ id: 'A b', title: 'A' }],
      }),
    ],
    [
      'a source without a title',
      kettu({ ...base, permissions: ['prompt.attach'], mentions: [{ id: 'a' }] }),
    ],
    [
      'two sources with one id',
      kettu({
        ...base,
        permissions: ['prompt.attach'],
        mentions: [1, 2].map(() => ({ id: 'a', title: 'A' })),
      }),
    ],
    [
      'more sources than a plugin may declare',
      kettu({
        ...base,
        permissions: ['prompt.attach'],
        mentions: Array.from({ length: 9 }, (_, i) => ({ id: `s${i}`, title: 'A' })),
      }),
    ],
    [
      'sources without a script to answer them',
      kettu({ permissions: ['prompt.attach'], mentions: [{ id: 'a', title: 'A' }] }),
    ],
    [
      'links without a script to answer them',
      kettu({ permissions: ['network:tracker.example.com'], links: [link] }),
    ],
    ['a kind of link without patterns', withLink([])],
    ['a pattern that is not text', withLink([1])],
    ['a pattern on a host with no network permission', withLink(['https://other.example.org/a'])],
    ['a pattern that is not https', withLink(['http://tracker.example.com/issues/{key}'])],
    ['a pattern with a query', withLink(['https://tracker.example.com/issues?a=1'])],
    ['a pattern with a fragment', withLink(['https://tracker.example.com/issues#top'])],
    ['a pattern with a port', withLink(['https://tracker.example.com:8443/issues'])],
    ['a pattern with a login', withLink(['https://me@tracker.example.com/issues'])],
    ['a pattern with an empty segment', withLink(['https://tracker.example.com/a//b'])],
    ['a pattern with a dot segment', withLink(['https://tracker.example.com/a/../b'])],
    ['a pattern with a rest that is not last', withLink(['https://tracker.example.com/**/b'])],
    ['a pattern with a capture twice', withLink(['https://tracker.example.com/{a}/{a}'])],
    ['a pattern with a badly named capture', withLink(['https://tracker.example.com/{1a}'])],
    ['a pattern longer than allowed', withLink([`https://tracker.example.com/${'a'.repeat(200)}`])],
    [
      'a pattern with more segments than allowed',
      withLink([`https://tracker.example.com/${Array(13).fill('a').join('/')}`]),
    ],
  ])('refuses %s', (_, text) => {
    expect(() => read(text)).toThrowError(expect.objectContaining({ code: 'invalid_params' }))
  })
})

describe('Bot channels with a connection per Bot', () => {
  const channel = (connection: unknown) =>
    parseBotChannels(
      [
        {
          id: 'telegram',
          title: { en: 'Telegram' },
          capabilities: { direct: true, pairing: true },
          connection,
        },
      ],
      'botChannels',
      [],
    )[0]!

  it('reads the credential fields and whose ids the owners are', () => {
    const decl = channel({
      noun: { en: 'bot', 'zh-CN': '机器人' },
      fields: [{ key: 'botToken', type: 'secret', title: 'Bot token', required: true }],
      ownerIdentity: 'platform',
    })
    expect(decl.connection).toEqual({
      noun: { en: 'bot', 'zh-CN': '机器人' },
      fields: [{ key: 'botToken', type: 'secret', title: 'Bot token', required: true }],
      ownerIdentity: 'platform',
    })
    expect(botChannelMode(decl)).toBe('connections')
  })

  it('reads field titles, descriptions and option titles written by language', () => {
    const decl = channel({
      fields: [
        {
          key: 'domain',
          type: 'select',
          title: { en: 'Service region', 'zh-CN': '服务区域' },
          description: { en: 'Feishu or Lark.', 'zh-CN': '飞书或 Lark。' },
          default: 'feishu',
          options: [
            { value: 'feishu', title: { en: 'Feishu (CN)', 'zh-CN': '飞书（国内）' } },
            { value: 'lark', title: 'Lark (Global)' },
          ],
        },
        { key: 'appSecret', type: 'secret', title: { 'zh-CN': '应用密钥' }, required: true },
      ],
      ownerIdentity: 'connection',
    })
    expect(decl.connection?.fields).toEqual([
      {
        key: 'domain',
        type: 'select',
        title: 'Service region',
        titles: { en: 'Service region', 'zh-CN': '服务区域' },
        description: 'Feishu or Lark.',
        descriptions: { en: 'Feishu or Lark.', 'zh-CN': '飞书或 Lark。' },
        default: 'feishu',
        options: [
          {
            value: 'feishu',
            title: 'Feishu (CN)',
            titles: { en: 'Feishu (CN)', 'zh-CN': '飞书（国内）' },
          },
          { value: 'lark', title: 'Lark (Global)' },
        ],
      },
      {
        key: 'appSecret',
        type: 'secret',
        title: '应用密钥',
        titles: { 'zh-CN': '应用密钥' },
        required: true,
      },
    ])
  })

  it("reads a plugin's own settings by language too", () => {
    const manifest = read(
      kettu({ settings: [{ key: 'a', type: 'string', title: { en: 'A', 'zh-CN': '甲' } }] }),
    )
    expect(manifest.kettu?.settings).toEqual([
      { key: 'a', type: 'string', title: 'A', titles: { en: 'A', 'zh-CN': '甲' } },
    ])
  })

  it.each([
    ['no fields', { fields: [], ownerIdentity: 'platform' }],
    [
      'a switch as a credential',
      { fields: [{ key: 'on', type: 'boolean', title: 'On' }], ownerIdentity: 'connection' },
    ],
    [
      'an unknown owner identity',
      { fields: [{ key: 'k', type: 'secret', title: 'K' }], ownerIdentity: 'everyone' },
    ],
    [
      'a title in an unknown language tag',
      {
        fields: [{ key: 'k', type: 'secret', title: { 'not a tag': 'K' } }],
        ownerIdentity: 'platform',
      },
    ],
    [
      'a title with no text',
      { fields: [{ key: 'k', type: 'secret', title: { en: ' ' } }], ownerIdentity: 'platform' },
    ],
  ])('refuses %s', (_, connection) => {
    expect(() => channel(connection)).toThrow()
  })

  it('tells shared apps and older chat channels apart', () => {
    const decl = (capabilities: Record<string, boolean>) =>
      parseBotChannels([{ id: 'x', title: 'X', capabilities }], 'botChannels', [])[0]!
    expect(botChannelMode(decl({ sharedApp: true, direct: true }))).toBe('shared')
    expect(botChannelMode(decl({ direct: false, pairing: false, scopes: true }))).toBe('shared')
    expect(botChannelMode(decl({ direct: true, pairing: true }))).toBe('legacy')
  })

  it('parses optional capabilities.proactiveSend boolean and rejects non-boolean values', () => {
    const enabled = parseBotChannels(
      [{ id: 'tg', title: 'Telegram', capabilities: { direct: true, proactiveSend: true } }],
      'botChannels',
      [],
    )[0]!
    expect(enabled.capabilities?.proactiveSend).toBe(true)

    const disabled = parseBotChannels(
      [{ id: 'tg', title: 'Telegram', capabilities: { proactiveSend: false } }],
      'botChannels',
      [],
    )[0]!
    expect(disabled.capabilities?.proactiveSend).toBe(false)

    expect(() =>
      parseBotChannels(
        [{ id: 'tg', title: 'Telegram', capabilities: { proactiveSend: 'yes' } }],
        'botChannels',
        [],
      ),
    ).toThrow()
  })
})

describe('syncBackend and remote.* permissions validation', () => {
  it('parses valid syncBackend with localized title/description and remote data permissions', () => {
    const parsed = read(
      kettu({
        script: './sh.kettu/main.js',
        api: 1,
        permissions: [
          'network:dav.example.com',
          'network.custom',
          'remote.hosts',
          'remote.forward',
          'remote.stream',
        ],
        syncBackend: {
          id: 'webdav',
          title: { en: 'WebDAV Vault', 'zh-CN': 'WebDAV 同步库' },
          description: { en: 'Zero-knowledge WebDAV backend', 'zh-CN': '零知识 WebDAV 后端' },
        },
      }),
    )
    expect(parsed.kettu?.syncBackend).toEqual({
      id: 'webdav',
      title: { en: 'WebDAV Vault', 'zh-CN': 'WebDAV 同步库' },
      description: { en: 'Zero-knowledge WebDAV backend', 'zh-CN': '零知识 WebDAV 后端' },
    })
    expect(parsed.kettu?.permissions).toEqual([
      'network:dav.example.com',
      'network.custom',
      'remote.hosts',
      'remote.forward',
      'remote.stream',
    ])
    expect(parsed.warnings).toEqual([])
  })

  it('accepts single-language title/description and warns on unknown extension fields', () => {
    const parsed = read(
      kettu({
        script: './main.js',
        api: 1,
        syncBackend: {
          id: 's3-custom-1',
          title: 'S3 Compatible',
          description: 'Self-hosted S3 bucket',
          futureFlag: true,
        },
      }),
    )
    expect(parsed.kettu?.syncBackend).toEqual({
      id: 's3-custom-1',
      title: { en: 'S3 Compatible' },
      description: { en: 'Self-hosted S3 bucket' },
    })
    expect(parsed.warnings).toHaveLength(1)
    expect(parsed.warnings[0]).toContain('futureFlag')
  })

  it('rejects syncBackend when script is missing', () => {
    expect(() =>
      read(
        kettu({
          syncBackend: {
            id: 'webdav',
            title: 'WebDAV',
          },
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'invalid_params' }))
  })

  it.each([
    ['syncBackend array', { script: './main.js', api: 1, syncBackend: [] }],
    ['syncBackend string', { script: './main.js', api: 1, syncBackend: 'webdav' }],
    [
      'id with uppercase or colon',
      { script: './main.js', api: 1, syncBackend: { id: 'WebDAV:1', title: 'W' } },
    ],
    [
      'id with underscore',
      { script: './main.js', api: 1, syncBackend: { id: 's3_custom', title: 'S3' } },
    ],
    ['empty id', { script: './main.js', api: 1, syncBackend: { id: '', title: 'W' } }],
    ['missing title', { script: './main.js', api: 1, syncBackend: { id: 'webdav' } }],
    ['blank title', { script: './main.js', api: 1, syncBackend: { id: 'webdav', title: '   ' } }],
    [
      'non-string description',
      { script: './main.js', api: 1, syncBackend: { id: 'webdav', title: 'W', description: 123 } },
    ],
  ])('rejects invalid syncBackend: %s', (_, entry) => {
    expect(() => read(kettu(entry))).toThrowError(
      expect.objectContaining({ code: 'invalid_params' }),
    )
  })
})

describe('memoryBackend manifest validation', () => {
  const validCapabilities = {
    semanticSearch: true,
    write: true,
    update: true,
    delete: true,
    sessionContext: true,
  }

  it('parses valid memoryBackend with localized title/description, layers, and capabilities', () => {
    const parsed = read(
      kettu({
        script: './sh.kettu/main.js',
        api: 1,
        permissions: ['network.custom'],
        memoryBackend: {
          id: 'mem0',
          title: { en: 'Mem0 Memory', 'zh-CN': 'Mem0 记忆' },
          description: { en: 'Semantic memory cloud', 'zh-CN': '语义记忆云服务' },
          layers: ['global', 'project', 'bot'],
          capabilities: validCapabilities,
        },
      }),
    )
    expect(parsed.kettu?.memoryBackend).toEqual({
      id: 'mem0',
      title: { en: 'Mem0 Memory', 'zh-CN': 'Mem0 记忆' },
      description: { en: 'Semantic memory cloud', 'zh-CN': '语义记忆云服务' },
      layers: ['global', 'project', 'bot'],
      capabilities: validCapabilities,
    })
    expect(parsed.warnings).toEqual([])
  })

  it('warns on unknown extension fields in memoryBackend', () => {
    const parsed = read(
      kettu({
        script: './main.js',
        api: 1,
        memoryBackend: {
          id: 'kb-read',
          title: 'Knowledge Base',
          layers: ['project'],
          capabilities: { ...validCapabilities, write: false, futureCap: true },
          extraField: 123,
        },
      }),
    )
    expect(parsed.kettu?.memoryBackend?.layers).toEqual(['project'])
    expect(parsed.kettu?.memoryBackend?.capabilities.write).toBe(false)
    expect(parsed.warnings.length).toBe(2)
  })

  it('rejects memoryBackend when script is missing', () => {
    expect(() =>
      read(
        kettu({
          memoryBackend: {
            id: 'mem0',
            title: 'Mem0',
            layers: ['global'],
            capabilities: validCapabilities,
          },
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'invalid_params' }))
  })

  it.each([
    ['empty layers', { layers: [], capabilities: validCapabilities }],
    ['duplicate layers', { layers: ['global', 'global'], capabilities: validCapabilities }],
    ['unknown layer', { layers: ['workspace'], capabilities: validCapabilities }],
    ['missing capabilities', { layers: ['global'] }],
    [
      'missing capability flag',
      { layers: ['global'], capabilities: { semanticSearch: true, write: true } },
    ],
    [
      'non-boolean capability flag',
      { layers: ['global'], capabilities: { ...validCapabilities, write: 'yes' } },
    ],
    ['invalid id', { id: 'Bad_Id', layers: ['global'], capabilities: validCapabilities }],
    ['blank title', { title: '   ', layers: ['global'], capabilities: validCapabilities }],
  ])('rejects invalid memoryBackend: %s', (_, patch) => {
    expect(() =>
      read(
        kettu({
          script: './main.js',
          api: 1,
          memoryBackend: {
            id: 'mem0',
            title: 'Mem0',
            ...patch,
          },
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'invalid_params' }))
  })
})

describe('sh.kettu.category allowlist and optional non-empty string validation', () => {
  it('parses omitted category as null with no warnings', () => {
    const parsed = read(kettu({}))
    expect(parsed.kettu?.category).toBeNull()
    expect(parsed.warnings).toEqual([])
  })

  it.each([
    ['category development', 'development', 'development'],
    ['category desktop-ui', 'desktop-ui', 'desktop-ui'],
    ['category notifications', 'notifications', 'notifications'],
    ['category bots', 'bots', 'bots'],
    ['trimmed whitespace', '  productivity  ', 'productivity'],
  ])('accepts %s without unknown-field warnings', (_, rawCategory, expected) => {
    const parsed = read(kettu({ category: rawCategory }))
    expect(parsed.kettu?.category).toBe(expected)
    expect(parsed.warnings).toEqual([])
  })

  it.each([
    ['empty string', ''],
    ['blank string', '   '],
    ['null', null],
    ['number', 123],
    ['boolean', true],
    ['array', ['development']],
    ['object', { en: 'development' }],
    ['overlong string', 'a'.repeat(2001)],
  ])('rejects invalid category: %s', (_, invalidCategory) => {
    expect(() => read(kettu({ category: invalidCategory }))).toThrowError(
      expect.objectContaining({ code: 'invalid_params' }),
    )
  })
})

describe('manifest catalog metadata parity (category, tags, locales, i18n, native)', () => {
  it('accepts top-level category, locales, and i18n without unknown-field warnings', () => {
    const parsed = read(
      manifest({
        category: '  development  ',
        locales: {
          en: { name: 'Review Kit', description: 'Reviews pull requests.' },
          'zh-CN': {
            title: 'Review Kit ZH',
            description: 'Reviews PRs in zh-CN.',
            summary: 'PR review',
          },
        },
        i18n: {
          ja: {
            title: 'Review Kit JA',
            description: 'Reviews PRs in ja.',
            about: 'Line 1\nLine 2',
          },
        },
      }),
    )
    expect(parsed.category).toBe('development')
    expect(parsed.locales).toEqual({
      en: { name: 'Review Kit', description: 'Reviews pull requests.' },
      'zh-CN': {
        title: 'Review Kit ZH',
        description: 'Reviews PRs in zh-CN.',
        summary: 'PR review',
      },
    })
    expect(parsed.i18n).toEqual({
      ja: { title: 'Review Kit JA', description: 'Reviews PRs in ja.', about: 'Line 1\nLine 2' },
    })
    expect(parsed.warnings).toEqual([])
  })

  it('still warns on truly unknown top-level fields alongside known metadata fields', () => {
    const parsed = read(
      manifest({
        category: 'development',
        locales: { en: { title: 'Kit' } },
        i18n: { en: { summary: 'Kit summary' } },
        unknownExtra: true,
      }),
    )
    expect(parsed.warnings).toHaveLength(1)
    expect(parsed.warnings[0]).toContain('unknownExtra')
  })

  it('accepts sh.kettu tags, locales, and native (boolean or non-empty object)', () => {
    const withObjectNative = read(
      kettu({
        tags: ['  Git  ', 'review', 'git', 'code-quality'],
        locales: {
          en: { title: 'Review Kit', description: 'Automated PR review.', summary: 'PR review' },
          'zh-CN': { name: 'Review Kit ZH', description: 'Automated review.' },
        },
        native: { platforms: ['darwin'], binary: 'kettu-helper' },
      }),
    )
    expect(withObjectNative.kettu?.tags).toEqual(['Git', 'review', 'code-quality'])
    expect(withObjectNative.kettu?.locales).toEqual({
      en: { title: 'Review Kit', description: 'Automated PR review.', summary: 'PR review' },
      'zh-CN': { name: 'Review Kit ZH', description: 'Automated review.' },
    })
    expect(withObjectNative.kettu?.native).toEqual({
      platforms: ['darwin'],
      binary: 'kettu-helper',
    })
    expect(withObjectNative.warnings).toEqual([])

    const withBoolTrue = read(kettu({ native: true }))
    expect(withBoolTrue.kettu?.native).toBe(true)
    expect(withBoolTrue.warnings).toEqual([])

    const withBoolFalse = read(kettu({ native: false }))
    expect(withBoolFalse.kettu?.native).toBe(false)
    expect(withBoolFalse.warnings).toEqual([])
  })

  it('accepts syncBackend alongside remote.* and usage.read permissions cleanly', () => {
    const parsed = read(
      kettu({
        script: './sh.kettu/main.js',
        api: 1,
        permissions: ['remote.hosts', 'remote.stream', 'remote.forward', 'usage.read'],
        syncBackend: {
          id: 'vault-s3',
          title: { en: 'Vault S3' },
          description: { en: 'Encrypted object storage' },
        },
      }),
    )
    expect(parsed.kettu?.permissions).toEqual([
      'remote.hosts',
      'remote.stream',
      'remote.forward',
      'usage.read',
    ])
    expect(parsed.kettu?.syncBackend).toEqual({
      id: 'vault-s3',
      title: { en: 'Vault S3' },
      description: { en: 'Encrypted object storage' },
    })
    expect(parsed.warnings).toEqual([])
  })

  it.each([
    ['top-level category empty', manifest({ category: '' })],
    ['top-level category whitespace', manifest({ category: '   ' })],
    ['top-level category with newline', manifest({ category: 'dev\ntools' })],
    ['top-level category non-string', manifest({ category: 42 })],
    ['top-level locales not an object', manifest({ locales: ['en'] })],
    [
      'top-level locales invalid language tag',
      manifest({ locales: { 'not a lang': { title: 'A' } } }),
    ],
    ['top-level locales non-object entry', manifest({ locales: { en: 'Review' } })],
    ['top-level locales non-string value', manifest({ locales: { en: { title: 123 } } })],
    ['top-level locales blank value', manifest({ locales: { en: { title: '   ' } } })],
    ['top-level locales newline in title', manifest({ locales: { en: { title: 'A\nB' } } })],
    ['top-level i18n not an object', manifest({ i18n: null })],
    ['top-level i18n invalid language tag', manifest({ i18n: { '123': { title: 'A' } } })],
    [
      'top-level i18n too many locales',
      manifest({
        i18n: Object.fromEntries(
          Array.from({ length: 13 }, (_, i) => [`en-r${i + 10}`, { title: 'A' }]),
        ),
      }),
    ],
    ['sh.kettu.tags not an array', kettu({ tags: 'git' })],
    ['sh.kettu.tags non-string item', kettu({ tags: ['git', 1] })],
    ['sh.kettu.tags blank item', kettu({ tags: ['  '] })],
    ['sh.kettu.tags newline in item', kettu({ tags: ['git\nhub'] })],
    ['sh.kettu.tags item over 32 chars', kettu({ tags: ['a'.repeat(33)] })],
    [
      'sh.kettu.tags more than 12 items',
      kettu({ tags: Array.from({ length: 13 }, (_, i) => `tag-${i}`) }),
    ],
    ['sh.kettu.locales not an object', kettu({ locales: 'en' })],
    ['sh.kettu.locales invalid language tag', kettu({ locales: { bad_tag: { title: 'A' } } })],
    [
      'sh.kettu.locales nested object value',
      kettu({ locales: { en: { title: { nested: 'x' } } } }),
    ],
    ['sh.kettu.native empty object', kettu({ native: {} })],
    ['sh.kettu.native null', kettu({ native: null })],
    ['sh.kettu.native string', kettu({ native: 'darwin' })],
    ['sh.kettu.native array', kettu({ native: ['darwin'] })],
    ['sh.kettu.native number', kettu({ native: 1 })],
  ])('refuses %s', (_, text) => {
    expect(() => read(text)).toThrowError(expect.objectContaining({ code: 'invalid_params' }))
  })
})

describe('sh.kettu quotaSource and providers.read', () => {
  it('parses quotaSource declaration and providers.read permission', () => {
    const parsed = read(
      kettu({
        script: './sh.kettu/main.js',
        api: 1,
        permissions: ['providers.read', 'network.custom'],
        quotaSource: {
          id: 'my-gateway',
          title: { en: 'My Gateway', 'zh-CN': '我的网关' },
          description: 'Reads read-only plan limits.',
          minRefreshSeconds: 120,
        },
      }),
    )
    expect(parsed.kettu?.permissions).toEqual(['providers.read', 'network.custom'])
    expect(parsed.kettu?.quotaSource).toEqual({
      id: 'my-gateway',
      title: { en: 'My Gateway', 'zh-CN': '我的网关' },
      description: { en: 'Reads read-only plan limits.' },
      minRefreshSeconds: 120,
    })
  })

  it('refuses quotaSource without a script or with an invalid id', () => {
    expect(() =>
      read(
        kettu({
          quotaSource: { id: 'my-gateway', title: 'My Gateway' },
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'invalid_params' }))

    expect(() =>
      read(
        kettu({
          script: './sh.kettu/main.js',
          api: 1,
          quotaSource: { id: 'Bad_ID!', title: 'Bad' },
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'invalid_params' }))
  })
})
