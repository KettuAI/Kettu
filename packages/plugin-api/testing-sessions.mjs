// @ts-check
// The stand-ins for the `sessions.*` calls that start and steer sessions. They work on the sessions
// the test gives and the ones the plugin starts, so a script reads back what it changed.

import { sessions as checks } from './checks.mjs'

/** @param {unknown} value */
const copy = (value) => JSON.parse(JSON.stringify(value))

/**
 * @param {{
 *   options: import('./testing.d.ts').PluginHarnessOptions,
 *   permissions: readonly string[],
 *   now: () => number,
 *   actions: Array<{ call: string, options: Record<string, unknown> }>,
 *   show: (session: any) => any,
 *   owned?: Set<string>,
 * }} parts
 *   `show` gives a session as the plugin's permissions let it see one.
 */
export function sessionStandIns({ options, permissions, now, actions, show, owned = new Set() }) {
  /** @type {Map<string, any>} */
  const sessions = new Map(
    (options.sessions ?? []).map((session) => /** @type {[string, any]} */ ([session.id, session])),
  )
  /** @type {Map<string, string | null>} */
  const titles = new Map()
  /** @type {Set<string>} */
  const own = new Set()
  /** @type {Map<string, any[]>} */
  const queues = new Map(
    Object.entries(options.sessionQueues ?? {}).map(([id, items]) => [id, [...items]]),
  )
  let nextId = 1
  let nextItem = 1

  /** @param {string[]} anyOf */
  const need = (...anyOf) => {
    if (anyOf.some((permission) => permissions.includes(permission))) return
    throw new Error(
      `This call needs the permission ${anyOf.map((permission) => `"${permission}"`).join(' or ')}`,
    )
  }
  /** @param {string} id */
  const find = (id) => {
    const session = sessions.get(id)
    if (!session) throw new Error(`No session ${id}`)
    return session
  }
  /** @param {any} session */
  const working = (session) =>
    ['starting', 'running', 'awaiting_permission'].includes(session.state)
  const limits = () => ({
    atOnce: null,
    perDay: null,
    working: [...own].filter((id) => working(find(id))).length,
    startedToday: owned.size,
    widestMode: 'default',
    ...options.sessionLimits,
  })
  /** What the user's limits would refuse, as Kettu does. */
  const mayStart = () => {
    const { atOnce, perDay, working: busy, startedToday } = limits()
    if (atOnce !== null && busy >= atOnce) {
      throw new Error(`The user lets this plugin have ${atOnce} sessions working at once`)
    }
    if (perDay !== null && startedToday >= perDay) {
      throw new Error(`The user lets this plugin start ${perDay} sessions a day`)
    }
  }
  /** @param {Record<string, unknown>} given */
  const add = (given) => {
    const id = `sess-${nextId++}`
    const info = {
      title: 'Plugin session',
      project: '/scratch',
      agent: 'claude',
      state: 'running',
      doing: 'working',
      parentId: null,
      archived: false,
      ...given,
      id,
      createdAt: now(),
      updatedAt: now(),
    }
    sessions.set(id, info)
    own.add(id)
    owned.add(id)
    return show(info)
  }
  /** @param {string} id @param {Record<string, unknown>} patch */
  const change = (id, patch) => {
    const next = { ...find(id), ...patch, updatedAt: now() }
    sessions.set(id, next)
    return show(next)
  }
  /**
   * A call of `sessions.control` on one session the test or the plugin made.
   * @param {Exclude<keyof typeof checks, 'sessions.get'>} call
   * @param {(id: string, opts: any, session: any) => unknown} run
   */
  const steer = (call, run) => [
    call,
    async (/** @type {any} */ opts = {}) => {
      need('sessions.control')
      checks[call](opts)
      const session = find(opts.id)
      const answer = await run(opts.id, opts, session)
      if (call !== 'sessions.queue') actions.push({ call, options: copy(opts) })
      return answer
    },
  ]

  return {
    /** Every session, whole: the ones the plugin started come first. */
    list: () => {
      const all = [...sessions.values()]
      return copy([
        ...all.filter(({ id }) => own.has(id)).reverse(),
        ...all.filter(({ id }) => !own.has(id)),
      ])
    },
    calls: {
      'sessions.start': async (/** @type {any} */ opts) => {
        need('sessions.start')
        checks['sessions.start'](opts)
        mayStart()
        actions.push({ call: 'sessions.start', options: copy(opts ?? {}) })
        if (options.sessionsStart) {
          const started = copy(await options.sessionsStart(opts))
          if (typeof started?.id === 'string') {
            sessions.set(started.id, started)
            own.add(started.id)
            owned.add(started.id)
          }
          return started
        }
        return add({
          ...(opts.title === undefined ? {} : { title: opts.title }),
          ...(opts.project === undefined ? {} : { project: opts.project }),
          ...(opts.agent === undefined ? {} : { agent: opts.agent }),
        })
      },
      'sessions.limits': () => {
        need('sessions.start', 'sessions.control', 'automation', 'bots.manage', 'settings.write')
        return limits()
      },
      'sessions.send': async (/** @type {any} */ opts) => {
        need('sessions.start', 'sessions.control')
        checks['sessions.send'](opts)
        actions.push({ call: 'sessions.send', options: copy(opts) })
        if (options.sessionsSend) return copy(await options.sessionsSend(opts))
        if (!permissions.includes('sessions.control') && !own.has(opts.id)) {
          throw new Error(`This plugin did not start session "${opts.id}"`)
        }
        const session = find(opts.id)
        // A session that waits for the user's answer gets the message after it.
        const waits = session.state === 'awaiting_permission'
        if (waits || (working(session) && !own.has(opts.id) && opts.now !== true)) {
          const queue = queues.get(opts.id) ?? []
          queue.push({
            id: `queued-${nextItem++}`,
            at: now(),
            from: 'plugin',
            own: true,
            text: opts.text,
          })
          queues.set(opts.id, queue)
          return { id: opts.id, delivered: 'queued' }
        }
        const delivered = working(session) && opts.now === true ? 'steered' : 'sent'
        change(opts.id, { state: 'running', doing: 'working' })
        return { id: opts.id, delivered }
      },
      ...Object.fromEntries([
        steer('sessions.stop', (id, _, session) => {
          const stopped = working(session)
          queues.delete(id)
          if (stopped) change(id, { state: 'ready', doing: null })
          return { id, stopped }
        }),
        steer('sessions.resume', (id, _, session) => {
          const resumed = !working(session) && (queues.get(id) ?? []).length > 0
          if (resumed) {
            queues.get(id)?.shift()
            change(id, { state: 'running', doing: 'working' })
          }
          return { id, resumed }
        }),
        steer('sessions.archive', (id, _, session) => {
          if (working(session)) {
            throw new Error('The session is working; stop it first with sessions.stop')
          }
          return change(id, { archived: true })
        }),
        steer('sessions.unarchive', (id) => change(id, { archived: false })),
        steer('sessions.rename', (id, opts, session) => {
          if (!titles.has(id)) titles.set(id, session.title)
          return change(id, { title: opts.title ?? titles.get(id) ?? null })
        }),
        steer('sessions.pin', (id, _, session) => {
          if (session.parentId) {
            throw new Error('A sub-session cannot be pinned; pin the session it belongs to')
          }
          return show(session)
        }),
        steer('sessions.setAgent', (id, opts, session) => {
          if (working(session)) throw new Error('The session is working; wait for it to finish')
          const { agent, model, effort, mode } = opts
          return change(id, copy({ agent, model, effort, mode }))
        }),
        steer('sessions.fork', (_, __, session) => {
          mayStart()
          return add({ ...session, state: 'ready', doing: null })
        }),
        steer('sessions.queue', (id, _, session) => ({
          paused: !working(session) && (queues.get(id) ?? []).length > 0,
          items: (queues.get(id) ?? []).map((item) => ({
            ...item,
            text: permissions.includes('sessions.content') ? item.text : null,
          })),
        })),
        steer('sessions.clearQueue', (id, opts) => {
          const queue = queues.get(id) ?? []
          const stays = queue.filter(
            (item) => item.from === 'kettu' || (opts.items && !opts.items.includes(item.id)),
          )
          queues.set(id, stays)
          return { id, cleared: queue.length - stays.length }
        }),
      ]),
    },
  }
}
