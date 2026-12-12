import { describe, expect, it } from 'vitest'
import { botChannelMode } from '@shared/plugin-bot-channels'
import { parseBotChannels, parseManifest } from './manifest'

const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
const manifest = (fields: Record<string, unknown>): string =>
  JSON.stringify({ $schema: SCHEMA, name: 'review-kit', ...fields })
const kettu = (entry: Record<string, unknown>): string =>
  manifest({ extensions: { 'sh.kettu': { format: 1, ...entry } } })
const read = (text: string) => parseManifest(text, '0.3.0')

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
      [
        'more than sixteen',
        { ...script, tools: Array.from({ length: 17 }, (_, i) => ({ ...lookup, name: `t${i}` })) },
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
    ['a permission outside the list', kettu({ permissions: ['files.read'] })],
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

  it("keeps a plugin's own settings to one text", () => {
    expect(() =>
      read(kettu({ settings: [{ key: 'a', type: 'string', title: { en: 'A', 'zh-CN': '甲' } }] })),
    ).toThrowError(expect.objectContaining({ code: 'invalid_params' }))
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
})

describe('syncBackend 与 remote.* 权限清单校验', () => {
  it('解析合法的 syncBackend（含多语言标题与描述）及远程数据原语权限', () => {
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

  it('支持单语言字符串标题与描述，并忽略未知扩展字段且记录告警', () => {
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

  it('拒绝声明了 syncBackend 但缺少 script 的插件清单', () => {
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
    ['syncBackend 非对象（数组）', { script: './main.js', api: 1, syncBackend: [] }],
    ['syncBackend 非对象（字符串）', { script: './main.js', api: 1, syncBackend: 'webdav' }],
    [
      'id 包含大写或冒号',
      { script: './main.js', api: 1, syncBackend: { id: 'WebDAV:1', title: 'W' } },
    ],
    [
      'id 包含下划线',
      { script: './main.js', api: 1, syncBackend: { id: 's3_custom', title: 'S3' } },
    ],
    ['id 为空字符串', { script: './main.js', api: 1, syncBackend: { id: '', title: 'W' } }],
    ['缺少 title', { script: './main.js', api: 1, syncBackend: { id: 'webdav' } }],
    [
      'title 为空空白',
      { script: './main.js', api: 1, syncBackend: { id: 'webdav', title: '   ' } },
    ],
    [
      'description 类型非法',
      { script: './main.js', api: 1, syncBackend: { id: 'webdav', title: 'W', description: 123 } },
    ],
  ])('拒绝非法 syncBackend：%s', (_, entry) => {
    expect(() => read(kettu(entry))).toThrowError(
      expect.objectContaining({ code: 'invalid_params' }),
    )
  })
})

describe('sh.kettu.category 字段白名单与可选非空字符串校验', () => {
  it('省略 category 时解析为 null 且不产生告警', () => {
    const parsed = read(kettu({}))
    expect(parsed.kettu?.category).toBeNull()
    expect(parsed.warnings).toEqual([])
  })

  it.each([
    ['Marketplace v2 官方分类 development', 'development', 'development'],
    ['Marketplace v2 官方分类 desktop-ui', 'desktop-ui', 'desktop-ui'],
    ['Marketplace v2 官方分类 notifications', 'notifications', 'notifications'],
    ['Marketplace v2 官方分类 bots', 'bots', 'bots'],
    ['首尾含空白字符时自动裁剪', '  productivity  ', 'productivity'],
  ])('合法识别 %s 且无未知字段警告', (_, rawCategory, expected) => {
    const parsed = read(kettu({ category: rawCategory }))
    expect(parsed.kettu?.category).toBe(expected)
    expect(parsed.warnings).toEqual([])
  })

  it.each([
    ['空字符串', ''],
    ['纯空白字符串', '   '],
    ['null', null],
    ['数字', 123],
    ['布尔值', true],
    ['数组', ['development']],
    ['对象', { en: 'development' }],
    ['超长字符串', 'a'.repeat(2001)],
  ])('拒绝非法 category：%s', (_, invalidCategory) => {
    expect(() => read(kettu({ category: invalidCategory }))).toThrowError(
      expect.objectContaining({ code: 'invalid_params' }),
    )
  })
})
