// The services external Bots are at, played on this computer for development: cue's API, what
// chatgpt.com answers about a dot, and what `mused.mjs` and `codex.mjs` beside this file ask for.
// Nothing here reaches the network, and no real account is needed.
//
//   node tools/fake-external/server.mjs [port]
//   KETTU_FAKE_EXTERNAL=http://127.0.0.1:4790 \
//   KETTU_FAKE_MUSED=$PWD/tools/fake-external/mused.mjs \
//   KETTU_FAKE_CODEX=$PWD/tools/fake-external/codex.mjs pnpm dev
//
// A message with "approve" in it asks for an approval, with "elsewhere" too for one that cue takes
// only in its own app, "later" is followed by one the assistant
// sends on its own, "fail" ends in an error and "slow" takes its time. `POST /control` changes the
// rest: { service, do: 'say' | 'user' | 'down' | 'up' | 'signOut' | 'signIn' | 'account', ... }.

import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'

const PORT = Number(process.argv[2] ?? 4790)
const ORIGIN = `http://127.0.0.1:${PORT}`
const PACE = Number(process.env.FAKE_EXTERNAL_PACE ?? 1)

let clock = Date.now() - 86_400_000
/** Times rise with each message, so no two share one. */
const now = () => (clock = Math.max(clock + 1, Date.now()))
const later = (ms, run) => setTimeout(run, ms * PACE)

/** The same id each time it starts, so what Kettu kept from the run before still fits. */
const idOf = (...parts) => {
  const hash = createHash('sha256').update(parts.join('/')).digest('hex')
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

const talk = (minutes, title, lines) => {
  let at = Date.now() - minutes * 60_000
  return {
    id: lines.length > 0 ? idOf(title, lines[0][1]) : randomUUID(),
    title,
    working: false,
    ask: null,
    updatedAt: at + lines.length * 20_000,
    messages: lines.map(([from, text]) => ({
      id: idOf(title, text),
      from,
      text,
      at: (at += 20_000),
    })),
  }
}

/** One account of a service: the main conversation first. */
const account = (id, name, email, talks) => ({ id, name, email, talks })

const services = {
  muse: {
    down: false,
    signedOut: false,
    next: 'ada',
    accounts: {
      ada: account('vm-ada', 'Ada', 'ada@example.com', [
        talk(190, 'Main', [
          ['user', 'What is on my calendar tomorrow?'],
          ['agent', 'Two things: a call with Lin at 10:00, and the dentist at 15:30.'],
          ['user', 'Move the dentist to Friday if they have a place.'],
          ['agent', 'I asked them. They usually answer within an hour, and I will tell you.'],
        ]),
        talk(1500, 'Trip to Kyoto', [
          ['user', 'Find a quiet place to stay in Kyoto for three nights in April.'],
          [
            'agent',
            'Three that fit:\n\n1. **Sanjo House**, by the river\n2. **Oka Inn**, ten minutes from the station\n3. **Machiya Hana**, a whole house',
          ],
        ]),
        talk(4000, 'Books to read', [
          ['user', 'Something short for the train.'],
          ['agent', '*The Housekeeper and the Professor* takes about three hours.'],
        ]),
      ]),
      bo: account('vm-bo', 'Bo', 'bo@example.com', [
        talk(60, 'Main', [
          ['user', 'Remind me to water the plants.'],
          ['agent', 'Every Sunday at 9:00, starting this week.'],
        ]),
      ]),
    },
  },
  cue: {
    down: false,
    signedOut: false,
    accounts: {
      'key-ada': account('cue-ada', 'Ada', 'ada@example.com', [
        talk(120, 'Main', [
          ['user', 'Summarize the three reports I sent you.'],
          ['agent', 'Done. All three say the same thing: **fewer, larger orders**.'],
        ]),
        talk(2000, 'Price watcher', [
          ['user', 'Tell me when the lamp costs less than 80.'],
          ['agent', 'I look twice a day.'],
        ]),
      ]),
    },
  },
  dots: {
    down: false,
    signedOut: false,
    next: 'ada',
    accounts: {
      ada: account('acct-ada', 'Ada', 'ada@example.com', [
        talk(45, 'Main', [
          ['user', 'Good morning.'],
          ['agent', 'Good morning. Anything I should look into today?'],
        ]),
      ]),
      bo: account('acct-bo', 'Bo', 'bo@example.com', [talk(30, 'Main', [['agent', 'Hello Bo.']])]),
    },
  },
}

const sent = []

function add(place, from, text, more = {}) {
  const message = { id: randomUUID(), from, text, at: now(), ...more }
  place.messages.push(message)
  place.updatedAt = message.at
  return message
}

function replyTo(text) {
  const topic = text.trim().replace(/\s+/g, ' ').slice(0, 60)
  return `About "${topic}": I looked into it.\n\n- First, the short answer is yes.\n- Then, it takes about a day.\n\nShall I go on?`
}

/** Answers a message the way its words ask for. */
function answer(place, text, service) {
  place.working = true
  place.stopped = false
  place.ask = null
  changed(service)
  const steps = /slow/i.test(text) ? 4 : 1
  later(700, () => add(place, 'thought', 'Looking at what you wrote'))
  later(1200, () => add(place, 'step', 'Searched the web', { status: 'success' }))
  const finish = () => {
    if (!place.working) return
    if (!/fail/i.test(text)) return write(place, replyTo(text), service)
    place.working = false
    add(place, 'error', 'Something went wrong on our side.')
    changed(service)
  }
  const wait = 1800 * steps
  if (/approve/i.test(text) && service !== 'dots') {
    later(wait, () => {
      place.ask = {
        id: randomUUID(),
        title: 'https://booking.example.com/pay',
        there: /elsewhere/i.test(text),
        then: finish,
      }
      changed(service)
    })
  } else later(wait, finish)
  if (/later/i.test(text)) {
    later(wait + 12_000, () =>
      add(place, 'agent', 'It is booked. The code is KX41.', { proactive: true }),
    )
  }
}

/** Writes an answer piece by piece, as Muse and dots show theirs. */
function write(place, text, service) {
  const words = text.split(/(?<=\s)/)
  const message = add(place, 'agent', '', { streaming: true })
  let shown = 0
  const next = () => {
    if (!place.working) return void (message.streaming = false)
    shown += 4
    message.text = words.slice(0, shown).join('')
    message.at = now()
    if (shown < words.length) return void later(350, next)
    message.streaming = false
    place.working = false
    changed(service)
  }
  next()
}

function decide(place, id, allowed, service) {
  const { ask } = place
  if (ask?.id !== id) return false
  place.ask = null
  if (allowed) later(600, ask.then)
  else {
    add(place, 'agent', 'All right, I left it.')
    place.working = false
    changed(service)
  }
  return true
}

const findTalk = (who, id) => who.talks.find((one) => one.id === id)

// Muse, asked by mused.mjs with the account its folder is signed in to.

function mused({ tool, args, account: key }) {
  const { muse } = services
  if (muse.down) return { ok: false, code: 'vm_unavailable', error: 'The computer does not answer' }
  const who = muse.signedOut ? null : muse.accounts[key]
  if (tool === 'muse_status') {
    return who
      ? {
          ok: true,
          authenticated: true,
          vm_id: who.id,
          vm_status: 'online',
          identity: { name: who.name, email: who.email },
        }
      : { ok: false, authenticated: false, auth_error: 'Sign in again', vm_id: null }
  }
  if (!who) return { ok: false, code: 'auth_error', error: 'Sign in again' }
  const place = args.session_id ? findTalk(who, args.session_id) : who.talks[0]
  if (tool === 'muse_threads') {
    const threads = who.talks.map((one, index) => ({
      session_id: one.id,
      title: one.title,
      updated_at_ms: one.updatedAt,
      is_primary: index === 0,
      status: one.stopped ? 'interrupted' : one.working ? 'running' : 'completed',
    }))
    return { ok: true, threads }
  }
  if (tool === 'muse_thread_create') {
    const made = talk(0, args.title ?? 'New conversation', [])
    who.talks.push(made)
    return { ok: true, session_id: made.id }
  }
  if (tool === 'muse_raw') return museRaw(who, args)
  if (!place) return { ok: false, error: '404 not found' }
  if (tool === 'muse_send') {
    sent.push({
      service: 'muse',
      talk: place.title,
      text: args.message,
      images: args.images?.length ?? 0,
    })
    add(place, 'user', args.message)
    answer(place, args.message, 'muse')
    return { ok: true }
  }
  if (tool === 'muse_history') {
    const events = place.messages
      .slice(-(args.limit ?? 50))
      .map((one, index) => museEvent(place, one, index))
    return { ok: true, events }
  }
  return { ok: false, code: 'invalid_arguments', error: `No tool ${tool}` }
}

function museEvent(place, one, seq) {
  const base = { message_id: one.id, seq, occurred_at_ms: one.at }
  const payload = { message_id: one.id, session_id: place.id, content: one.text }
  if (one.from === 'user') return { ...base, event_name: 'message.user', payload }
  if (one.from === 'thought' || one.from === 'step') {
    return {
      ...base,
      event_name: 'message.assistant',
      payload: { ...payload, channel: 'commentary' },
    }
  }
  const metadata = { streaming: one.streaming === true, proactive: one.proactive === true }
  return { ...base, event_name: 'message.assistant', payload: { ...payload, metadata } }
}

function museRaw(who, { method, path_params: path, body }) {
  if (method === 'egress.approvals') {
    const approvals = who.talks.flatMap((place) =>
      place.ask
        ? [
            {
              approval_id: place.ask.id,
              status: 'pending',
              method: 'POST',
              url: place.ask.title,
              reason: 'Pays 240.00 for the booking.',
              session_id: place.id,
            },
          ]
        : [],
    )
    return { ok: true, result: { approvals } }
  }
  if (method === 'egress.approval.decide') {
    const allowed = body.decision !== 'reject_once'
    const done = who.talks.some((place) => decide(place, path.approval_id, allowed, 'muse'))
    return done ? { ok: true, result: {} } : { ok: false, error: '404 not found' }
  }
  if (method === 'chat.cancel') {
    const place = body.session_id ? findTalk(who, body.session_id) : who.talks[0]
    if (place) Object.assign(place, { working: false, stopped: true })
    return { ok: true, result: {} }
  }
  return { ok: false, code: 'invalid_arguments', error: `No method ${method}` }
}

// cue's public API, by https://open.manus.ai/docs/v2.

const cueFail = (status, code, message) => ({
  status,
  body: { ok: false, error: { code, message } },
})
const seconds = (ms) => String(Math.floor(ms / 1000))

function cue(method, query, body, key) {
  const { cue: service } = services
  if (service.down) return cueFail(503, 'unavailable', 'Try again later')
  const who = service.signedOut ? null : service.accounts[key]
  if (!who) return cueFail(401, 'unauthenticated', 'The API key is not valid')
  const ok = (more) => ({ status: 200, body: { ok: true, request_id: randomUUID(), ...more } })
  const id = query.get('task_id') ?? body?.task_id
  const place = id === 'agent-default-main_task' ? who.talks[0] : id && findTalk(who, id)
  if (method === 'user.me') return ok({ user_id: who.id, name: who.name, email: who.email })
  if (method === 'agent.list') {
    const data = who.talks.map((one, index) => ({
      id: index === 0 ? 'agent-default' : `agent-${one.id}`,
      nickname: index === 0 ? 'cue' : one.title,
      task_id: one.id,
    }))
    return ok({ data })
  }
  if (method === 'task.list') {
    const data = who.talks[0].subtasks ?? []
    return ok({ data: query.get('agent_id') === 'agent-default' ? data : [] })
  }
  const task = who.talks[0].subtasks?.find((one) => one.id === id)
  if (task && method === 'task.listMessages') return ok({ messages: task.said.toReversed() })
  if (!place) return cueFail(404, 'not_found', 'No such task')
  if (method === 'task.detail') {
    return ok({ task: { id: place.id, title: place.title, updated_at: seconds(place.updatedAt) } })
  }
  if (method === 'task.listMessages') {
    const messages = [...place.messages.map(cueEvent), cueStatus(place)].reverse()
    return ok({ messages: messages.slice(0, Number(query.get('limit') ?? 50)) })
  }
  if (method === 'task.sendMessage') {
    const { content } = body.message
    const words =
      typeof content === 'string'
        ? content
        : (content.find((part) => part.type === 'text')?.text ?? '')
    const images = typeof content === 'string' ? 0 : content.filter((p) => p.type === 'file').length
    sent.push({ service: 'cue', talk: place.title, text: words, images })
    add(place, 'user', words)
    if (/subtask/i.test(words)) {
      const task = {
        id: randomUUID(),
        title: 'Compare the five offers',
        created_at: seconds(now() + 1500),
        updated_at: seconds(now() + 1500),
        status: 'running',
        task_url: 'https://manus.im/app',
        said: [],
      }
      place.subtasks = [...(place.subtasks ?? []), task]
      const says = (after, content, status) =>
        later(after, () => {
          const at = now()
          task.said.push({
            id: randomUUID(),
            timestamp: at,
            type: 'assistant_message',
            assistant_message: { content, attachments: [] },
          })
          Object.assign(task, { status, updated_at: seconds(at) })
        })
      says(3000, 'Five offers are in, two of them over the budget.', 'running')
      says(8000, 'The third one is cheapest with everything included.', 'stopped')
    }
    answer(place, words, 'cue')
    return ok({ task_id: place.id })
  }
  if (method === 'task.stop') {
    place.working = false
    place.ask = null
    return ok({})
  }
  if (method === 'task.confirmAction') {
    return decide(place, body.event_id, body.input.accept === true, 'cue')
      ? ok({})
      : cueFail(404, 'not_found', 'Nothing waits for that')
  }
  return cueFail(404, 'not_found', `No method ${method}`)
}

function cueEvent(one) {
  const base = { id: one.id, timestamp: one.at }
  const content = one.text
  if (one.from === 'user') return { ...base, type: 'user_message', user_message: { content } }
  if (one.from === 'thought') return { ...base, type: 'explanation', explanation: { content } }
  if (one.from === 'error') return { ...base, type: 'error_message', error_message: { content } }
  if (one.from === 'step') {
    const used = { action_id: one.id, tool: 'browser', brief: one.text, status: one.status }
    return { ...base, type: 'tool_used', tool_used: used }
  }
  const text = one.streaming ? '' : content
  return {
    ...base,
    type: 'assistant_message',
    assistant_message: { content: text, attachments: [] },
  }
}

function cueStatus(place) {
  const { ask } = place
  const status_detail = ask
    ? {
        waiting_for_event_id: ask.id,
        waiting_for_event_type: ask.there ? 'webdevRequestSecrets' : 'gmailSendAction',
        waiting_description: ask.there
          ? 'Add the key of the site'
          : 'Send the mail to lin@example.com',
      }
    : undefined
  const agent_status = ask ? 'waiting' : place.working ? 'running' : 'stopped'
  const last = place.messages.at(-1)
  return {
    id: `status-${last?.id}-${agent_status}`,
    timestamp: (last?.at ?? 0) + 1,
    type: 'status_update',
    status_update: { agent_status, status_detail },
  }
}

// chatgpt.com, for the one conversation with a dot.

const rooms = new Map()

function dots(method, path, query, body, token) {
  const { dots: service } = services
  if (service.down) return { status: 503, body: {} }
  const key = token?.split('.')[2]
  const who = service.signedOut ? null : service.accounts[key]
  if (!who) return { status: 401, body: {} }
  const place = who.talks[0]
  const ok = (value) => ({ status: 200, body: value })
  if (path === '/backend-api/me') return ok({ id: `user-${key}` })
  if (path === '/backend-api/tbo') {
    return ok({ items: [{ id: `dot-${key}`, is_primary: true, messaging_room_id: place.id }] })
  }
  if (path === '/backend-api/celsius/ws/user') {
    return ok({ websocket_url: `ws://127.0.0.1:${PORT}/ws?key=${key}` })
  }
  const room = `/backend-api/messaging/rooms/${place.id}`
  if (path === room) {
    const members = [
      { account_user_id: `user-${key}` },
      { account_user_id: `bot-${key}`, aeon_id: `dot-${key}` },
    ]
    return ok({ id: place.id, aeon_id: `dot-${key}`, members })
  }
  if (path === `${room}/messages` && method === 'POST') {
    const { text } = body.content
    sent.push({ service: 'dots', talk: place.title, text, images: 0 })
    const message = add(place, 'user', text, { ref: body.request_id })
    answer(place, text, 'dots')
    return ok({ id: message.id })
  }
  if (path === `${room}/messages`) {
    const before = query.get('before')
    const end = before
      ? place.messages.findIndex((one) => one.id === before)
      : place.messages.length
    const start = Math.max(0, end - Number(query.get('limit') ?? 32))
    const items = place.messages.slice(start, end).flatMap((one) => dotItem(one, key))
    return ok({ items, prev_cursor: start > 0 ? place.messages[start].id : null })
  }
  return { status: 404, body: {} }
}

function dotItem(one, key) {
  if (one.from === 'step') return []
  const user = one.from === 'user'
  return [
    {
      id: one.id,
      created_at: one.at / 1000,
      account_user_id: `${user ? 'user' : 'bot'}-${key}`,
      content: { text: one.text },
      status: one.streaming ? 'in_progress' : one.from === 'error' ? 'failed' : 'completed',
      ...(one.ref ? { request_id: one.ref } : {}),
      ...(one.from === 'thought' ? { channel: 'commentary' } : {}),
    },
  ]
}

/** Tells the sockets of a dot's room whether it works. */
function changed(service) {
  if (service !== 'dots') return
  for (const room of rooms.values()) room.tell()
}

const sockets = new WebSocketServer({ noServer: true })
sockets.on('connection', (socket, request) => {
  const key = new URL(request.url, ORIGIN).searchParams.get('key')
  const place = services.dots.accounts[key].talks[0]
  const topic_id = `calpico-room-live:${place.id}`
  let revision = 0
  const room = {
    subscription: null,
    tell() {
      if (!room.subscription) return
      const threads = [
        {
          turn_id: 'turn',
          stream_state: 'attached',
          turn_status: place.working ? 'in_progress' : 'completed',
        },
      ]
      const state = { type: 'calpico-room-live-state', version: 1, room_id: place.id, threads }
      const payload = { ...state, subscription_id: room.subscription, revision: ++revision }
      const message = { type: 'calpico-room-live', payload }
      socket.send(JSON.stringify([{ type: 'message', topic_id, payload: message }]))
    },
  }
  socket.on('message', (data) => {
    for (const { id, command } of JSON.parse(String(data))) {
      if (command.type !== 'subscribe') continue
      rooms.set(place.id, room)
      socket.send(JSON.stringify([{ id, reply: { type: 'subscribe', topic_id } }]))
    }
  })
  socket.on('close', () => rooms.get(place.id) === room && rooms.delete(place.id))
})

function liveStream(path, response) {
  const room = rooms.get(path.split('/')[4])
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  if (!room) return void response.end()
  room.subscription = randomUUID()
  const ready = { type: 'calpico-room-live-ready', version: 1, subscription_id: room.subscription }
  response.write(`data: ${JSON.stringify({ ...ready, room_id: path.split('/')[4] })}\n\n`)
  room.tell()
}

function control(order) {
  const service = services[order.service]
  if (order.do === 'down') service.down = true
  else if (order.do === 'up') service.down = false
  else if (order.do === 'signOut') service.signedOut = true
  else if (order.do === 'signIn') service.signedOut = false
  else if (order.do === 'account') service.next = order.account
  else if (order.do === 'say' || order.do === 'user') {
    const who = service.accounts[order.account ?? Object.keys(service.accounts)[0]]
    const place = who.talks.find((one) => [one.id, one.title].includes(order.talk ?? 'Main'))
    const from = order.do === 'say' ? 'agent' : 'user'
    add(place, from, order.text, from === 'agent' ? { proactive: true } : {})
  }
  return { next: { muse: services.muse.next, dots: services.dots.next }, sent }
}

const bodyOf = async (request) => {
  const parts = []
  for await (const part of request) parts.push(part)
  const text = Buffer.concat(parts).toString('utf8')
  return text ? JSON.parse(text) : null
}

const server = createServer((request, response) => {
  void (async () => {
    const url = new URL(request.url, ORIGIN)
    const body = request.method === 'POST' ? await bodyOf(request) : null
    const answered = (status, value) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(value))
    }
    if (url.pathname === '/control') return answered(200, control(body ?? {}))
    if (url.pathname === '/mused') return answered(200, mused(body))
    if (url.pathname === '/login') {
      response.writeHead(200, { 'content-type': 'text/html' })
      return response.end('<p>Signed in. You can close this page.</p>')
    }
    if (url.pathname.endsWith('/live')) return liveStream(url.pathname, response)
    const { status, body: value } = url.pathname.startsWith('/v2/')
      ? cue(url.pathname.slice(4), url.searchParams, body, request.headers['x-manus-api-key'])
      : dots(request.method, url.pathname, url.searchParams, body, request.headers.authorization)
    answered(status, value)
  })().catch((error) => {
    console.error(error)
    response.destroy()
  })
})
server.on('upgrade', (request, socket, head) => {
  sockets.handleUpgrade(request, socket, head, (open) => sockets.emit('connection', open, request))
})
server.listen(PORT, '127.0.0.1', () => console.log(`Playing Muse, cue and dots at ${ORIGIN}`))
