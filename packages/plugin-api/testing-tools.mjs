// @ts-check
// The test harness's `tools.*` and `extensions.*`: the same checks Kettu makes of a tool's name,
// its permission and its session, with your own handler as the tool.

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { flag } from './checks.mjs'

const PART_BYTES = 600_000
const PART_CHARS = 150_000
const EXTENSION_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/
const SKILL_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
const KINDS = ['mcp', 'skill', 'command']
const SECRET_REFERENCE = /\{\{secret:([a-z][a-zA-Z0-9_]{0,63})\}\}/g
const LIKE_SECRET = /\{\{\s*secrets?\b/i

/**
 * Refuses a server that names a secret Kettu would not give it.
 * @param {any} server
 * @param {Map<string, any>} declared
 */
function checkSecrets(server, declared) {
  const { name, type, env, headers, ...rest } = server
  const others = [rest.command, rest.url, ...(rest.args ?? [])]
  if (others.some((text) => LIKE_SECRET.test(String(text ?? '')))) {
    throw new Error(`A secret can only be named in a value of env or headers ("${name}")`)
  }
  for (const value of Object.values((type === 'stdio' ? env : headers) ?? {})) {
    const text = String(value)
    if (LIKE_SECRET.test(text.replace(SECRET_REFERENCE, ''))) {
      throw new Error('Write a secret as {{secret:key}}, with the key of a secret setting')
    }
    for (const [, key = ''] of text.matchAll(SECRET_REFERENCE)) {
      if (declared.get(key)?.type !== 'secret') {
        throw new Error(`"${key}" is not a setting of the type "secret" in the plugin's manifest`)
      }
    }
  }
}

/**
 * @typedef {{ group: string, permission?: string, session?: true, closed?: string, instead?: string }} ToolRule
 * @type {{ tools: Record<string, ToolRule> }}
 */
const TABLE = JSON.parse(readFileSync(new URL('./kettu-tools.json', import.meta.url), 'utf8'))

/** @param {string} text */
function frontmatter(text) {
  const block = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1] ?? ''
  /** @param {string} key */
  const field = (key) =>
    new RegExp(`^${key}:[ \\t]*(.+)$`, 'm')
      .exec(block)?.[1]
      ?.trim()
      .replace(/^(['"])(.*)\1$/, '$2') ?? ''
  return { name: field('name'), description: field('description') }
}

/**
 * @param {string[]} permissions
 * @param {import('./testing.d.ts').PluginHarnessOptions} options
 * @param {Map<string, any>} [declared] The plugin's settings, by key.
 * @param {Set<string>} [started] Session IDs started by this plugin.
 */
export function toolCalls(permissions, options, declared = new Map(), started = new Set()) {
  /** @type {import('./testing.d.ts').RecordedToolCall[]} */
  const calls = []
  /** @type {Map<string, { kind: string, mimeType: string, body: Buffer | string }>} */
  const held = new Map()
  /** @type {import('./index.d.ts').AddedExtension[]} */
  const added = []
  /** The sessions whose agent called one of the plugin's tools that still runs. */
  /** @type {string[]} */
  const working = []
  const children = new Set((options.sessions ?? []).filter((s) => s.parentId).map((s) => s.id))

  /**
   * @param {string} permission
   * @param {string} what
   */
  const need = (permission, what) => {
    if (permissions.includes(permission)) return
    throw new Error(`${what} needs the permission "${permission}"`)
  }

  /** @param {import('./index.d.ts').AddedExtension} item */
  const add = (item) => {
    const at = added.findIndex((other) => other.kind === item.kind && other.name === item.name)
    if (at < 0) added.push(item)
    else added[at] = item
    return item
  }

  return {
    calls,
    added,
    /**
     * Runs a tool of the plugin's as an agent's session calls it.
     * @template T
     * @param {string | null} session
     * @param {() => Promise<T> | T} run
     */
    async during(session, run) {
      if (session !== null) working.push(session)
      try {
        return await run()
      } finally {
        if (session !== null) working.splice(working.indexOf(session), 1)
      }
    },
    /** @type {Record<string, (...args: any[]) => any>} */
    api: {
      'tools.list': () => ({
        tools: Object.entries(TABLE.tools).flatMap(([name, rule]) =>
          rule.permission !== undefined && permissions.includes(rule.permission)
            ? [
                {
                  name,
                  title: name,
                  description: '',
                  inputSchema: { type: 'object' },
                  group: rule.group,
                  permission: rule.permission,
                  readOnly: false,
                  needsSession: rule.session === true,
                },
              ]
            : [],
        ),
      }),
      'tools.call': async (name, givenInput, givenOptions) => {
        // What a script leaves out arrives as null.
        const input = givenInput ?? {}
        const how = givenOptions ?? {}
        const session = how.session ?? undefined
        const rule = Object.hasOwn(TABLE.tools, name) ? TABLE.tools[name] : undefined
        if (!rule) throw new Error(`There is no tool "${name}"`)
        if (rule.permission === undefined) {
          const instead = rule.instead ? ` Use ${rule.instead} instead.` : ''
          throw new Error(`"${name}" is closed to plugins: ${rule.closed}.${instead}`)
        }
        need(rule.permission, `"${name}"`)
        const asChild = flag(how, 'asChild')
        const ctrl = permissions.includes('sessions.control')
        if (asChild && (name !== 'start_session' || typeof session !== 'string' || !session.trim()))
          throw new Error('asChild applies only to "start_session" and requires { session }')
        if (asChild && !ctrl && !working.includes(session) && !started.has(session))
          throw new Error('With asChild, session must name an allowed parent')
        if (!asChild && session !== undefined && !working.includes(session))
          throw new Error('session may name only the session whose agent called this plugin’s tool')
        if (rule.session && session === undefined) {
          throw new Error(`"${name}" shows something in a session, so its call has to name one`)
        }
        if (asChild && children.has(session))
          return { text: 'Only a top-level session can nest', data: null, failed: true, parts: [] }
        const call = { name, input, options: how }
        calls.push(call)
        const answer = (await options.toolsCall?.(call)) ?? {}
        const id = /** @type {{ id?: string } | null} */ (answer.data)?.id
        if (name === 'start_session' && !answer.failed && typeof id === 'string' && id) {
          started.add(id)
          if (asChild) children.add(id)
        }
        const parts = (answer.parts ?? []).map(({ kind, mimeType, body }) => {
          const id = randomUUID()
          held.set(id, { kind, mimeType, body })
          return { id, kind, mimeType, size: body.length }
        })
        return {
          text: answer.text ?? '',
          data: answer.data ?? null,
          failed: answer.failed === true,
          parts,
        }
      },
      'tools.read': (id, how) => {
        const { offset = 0, length = undefined } = how ?? {}
        const part = held.get(id)
        if (!part) throw new Error(`There is no part "${id}"`)
        const text = typeof part.body === 'string'
        const most = text ? PART_CHARS : PART_BYTES
        if (!text && (offset % 3 !== 0 || (length ?? 0) % 3 !== 0)) {
          throw new Error('offset and length must be multiples of 3 for an image or audio')
        }
        if ((length ?? most) > most) throw new Error(`length must be at most ${most}`)
        const end = Math.min(part.body.length, offset + (length ?? most))
        return {
          data:
            typeof part.body === 'string'
              ? part.body.slice(offset, end)
              : part.body.subarray(offset, end).toString('base64'),
          encoding: text ? 'text' : 'base64',
          size: part.body.length,
          next: end < part.body.length ? end : null,
        }
      },
      'extensions.addMcpServer': (server) => {
        need('extensions.register', 'extensions.addMcpServer')
        const { name, type } = server ?? {}
        if (!EXTENSION_NAME.test(name ?? '')) throw new Error('name is not one a server may have')
        const http = type === 'streamable-http' || type === 'sse'
        if (http ? !URL.canParse(server.url) : type !== 'stdio' || !server.command) {
          throw new Error('Give a stdio server a command, and an http one its url')
        }
        checkSecrets(server, declared)
        const runs = http ? server.url : [server.command, ...(server.args ?? [])].join(' ')
        return add({ kind: 'mcp', name, description: '', type, runs, on: true, agents: 'all' })
      },
      'extensions.addSkill': (skill) => {
        need('extensions.register', 'extensions.addSkill')
        const folder = skill?.folder
        const { name, description } = folder
          ? { name: String(folder).split('/').pop() ?? '', description: String(folder) }
          : frontmatter(String(skill?.text ?? ''))
        if (!SKILL_NAME.test(name) || description === '') {
          throw new Error('A SKILL.md needs a valid name and a description in its frontmatter')
        }
        return add({ kind: 'skill', name, description, on: true, agents: 'all' })
      },
      'extensions.addCommand': (command) => {
        need('extensions.register', 'extensions.addCommand')
        const { name, text } = command ?? {}
        if (!EXTENSION_NAME.test(name ?? '') || typeof text !== 'string' || text.trim() === '') {
          throw new Error('A command needs a valid name and the text of its Markdown file')
        }
        const { description } = frontmatter(text)
        return add({ kind: 'command', name, description, on: true, agents: 'all' })
      },
      'extensions.remove': (item) => {
        need('extensions.register', 'extensions.remove')
        if (!KINDS.includes(item?.kind)) throw new Error(`kind must be one of ${KINDS.join(', ')}`)
        const at = added.findIndex((own) => own.kind === item.kind && own.name === item.name)
        if (at >= 0) added.splice(at, 1)
        return at >= 0
      },
      'extensions.list': (how) => {
        const kind = how?.kind
        need('extensions.register', 'extensions.list')
        return added.filter((item) => kind === undefined || item.kind === kind)
      },
    },
  }
}
