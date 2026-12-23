// @ts-check
/// <reference path="../../index.d.ts" />

/**
 * A message to the bot, as the made-up service gives it; a private one has no topic.
 * @typedef {{
 *   id: string
 *   room: string
 *   topic: { id: string, name: string } | null
 *   text: string
 *   from: { id: string, name: string, guest: boolean, bot: boolean }
 * }} ChatMessage
 */

const CHANNEL = 'example-chat'

/** What runs for each connection, so a stopped or restarted one ends. @type {Map<string, symbol>} */
const running = new Map()

/** @param {string} connection @param {string} path @param {unknown} [body] */
async function api(connection, path, body = {}) {
  const { token } = await kettu.call('bots.credentials', { channel: CHANNEL, connection })
  const answer = await kettu.call('network.fetch', `https://chat.example.com/${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (answer.status !== 200) throw new Error(`Example Chat answered ${answer.status}`)
  return JSON.parse(answer.body)
}

/** @param {string} connection */
async function identityOf(connection) {
  const me = await api(connection, 'me')
  return { id: me.id, label: me.name }
}

/** @param {string} connection @param {ChatMessage} message */
function passOn(connection, message) {
  return kettu.call('bots.inbound', {
    channel: CHANNEL,
    connection,
    dedupId: message.id,
    chatId: message.room,
    threadId: message.topic?.id,
    messageId: message.id,
    senderId: message.from.id,
    senderLabel: message.from.name,
    isDirect: message.topic === null,
    text: message.text,
    key: message.topic?.id,
    keyTitle: message.topic?.name,
    role: message.from.guest ? 'guest' : 'member',
    fromBot: message.from.bot,
  })
}

/** Asks for new messages until the connection stops. @param {string} connection */
async function listen(connection) {
  const run = Symbol(connection)
  running.set(connection, run)
  const { roles } = await kettu.call('bots.list', { channel: CHANNEL, connection })
  let state = ''
  /**
   * @param {{
   *   state: 'connected' | 'reconnecting'
   *   detail?: string
   *   identity?: { id: string, label: string }
   * }} status
   */
  const report = async (status) => {
    if (status.state === state) return
    await kettu.call('bots.channelStatus', { channel: CHANNEL, connection, ...status })
    state = status.state
  }
  while (running.get(connection) === run) {
    try {
      const identity = state === 'connected' ? undefined : await identityOf(connection)
      const { messages } = await api(connection, 'messages')
      await report({ state: 'connected', identity })
      for (const message of messages) {
        // A Kettu from before roles would answer other bots.
        if (roles || !message.from.bot) await passOn(connection, message)
      }
    } catch (error) {
      await report({ state: 'reconnecting', detail: String(error) })
    }
    await new Promise((resolve) => setTimeout(() => resolve(null), 2000))
  }
}

kettu.on('botChannel.start', ({ connection }) => {
  if (connection) listen(connection.id).catch((error) => console.error(String(error)))
})

kettu.on('botChannel.stop', ({ connection }) => {
  if (connection) running.delete(connection)
})

kettu.on('botChannel.test', async ({ connection }) => {
  if (!connection) return { ok: false, error: 'No connection' }
  return { ok: true, identity: await identityOf(connection.id) }
})

kettu.on('botChannel.reply', async ({ connection, chatId, threadId, payload }) => {
  if (!connection) return
  await api(connection, 'send', { room: chatId, topic: threadId, text: payload.body })
})
