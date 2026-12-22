// A Bot's reply with files through a real script: the listener uploads them by their handles, the
// reply counts as sent only once it is done, and the handles end with it.

import { afterEach, describe, expect, it } from 'vitest'
import { botChannelTrigger, type PluginBotChannelDecl } from '@shared/plugin-bot-channels'
import { ChannelOutbox } from '../bots/channels/outbound'
import type { InstalledBotChannel } from '../plugins/service'
import { pluginClient } from '../testing/plugin-host'
import { createPluginApi, type PluginApiDeps } from './functions'
import type { HttpRequest } from './network'
import { OutboundFiles } from './outbound-files'

const PLUGIN = 'p111111111111'
const TRIGGER = botChannelTrigger('chat')
const png = {
  name: 'chart.png',
  mimeType: 'image/png',
  kind: 'image' as const,
  bytes: new Uint8Array([137, 80, 78, 71, 0, 255]),
}

let stop: (() => void) | null = null
afterEach(() => stop?.())

function setup(source: string, outboundFiles = true) {
  const sent: HttpRequest[] = []
  const files = new OutboundFiles()
  const functions = createPluginApi({
    outboundFiles: files,
    transport: async (request: HttpRequest) => {
      sent.push(request)
      return { status: 200, headers: {}, body: '{}' }
    },
  } as unknown as PluginApiDeps)
  const { client, host } = pluginClient({ functions })
  stop = () => {
    client.stop()
    host.stop()
  }
  host.scripts.set('/chat.js', source)
  client.register({ id: PLUGIN, scriptPath: '/chat.js', activation: [TRIGGER] }, [
    'network:api.example.com',
    'bots.bridge',
  ])
  const outbox = new ChannelOutbox({
    installedChannels: () => [],
    deliver: async (id, trigger, event, payload) => {
      await client.activate(id, trigger)
      await client.deliverEvent(id, event, payload)
    },
    hook: async () => [],
    hookReply: async (id, trigger, event, payload, deadline) => {
      await client.activate(id, trigger)
      return client.hookReply(id, event, payload, deadline)
    },
    lendFiles: (id, list, use) => files.lend(id, list, use),
  })
  const channel: PluginBotChannelDecl = {
    id: 'chat',
    title: { en: 'Chat' },
    capabilities: { direct: true, outboundFiles },
  }
  const item = { pluginId: PLUGIN, channel } as InstalledBotChannel
  const reply = () =>
    outbox.reply(item, { chatId: 'c1', payload: { body: 'Here' } }, { ready: [png], unsent: 0 })
  return { host, sent, reply }
}

const upload = `kettu.call('network.upload', {
  url: 'https://api.example.com/send', file: { handle: file.handle, field: 'photo' },
})`

describe('a reply with files', () => {
  it('waits for the listener to upload them, then takes the handles back', async () => {
    const { host, sent, reply } = setup(`
      kettu.on('botChannel.reply', async ({ payload }) => {
        const [file] = payload.files
        console.log('GOT ' + JSON.stringify({ ...file, handle: typeof file.handle }))
        await ${upload}
        setTimeout(() => ${upload}.catch((error) => console.log('LATE ' + error.message)), 50)
      })
    `)
    await reply()
    expect(sent).toHaveLength(1)
    const form = await new Response(sent[0]!.body as Uint8Array<ArrayBuffer>, {
      headers: { 'content-type': sent[0]!.headers['content-type']! },
    }).formData()
    const got = form.get('photo') as File
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(png.bytes)
    expect(host.logs).toContain(
      `${PLUGIN} info GOT {"handle":"string","name":"chart.png","size":6,"mimeType":"image/png","kind":"image"}`,
    )
    await expect
      .poll(() => host.logs.find((line) => line.includes('LATE')))
      .toContain('already done')
    expect(sent).toHaveLength(1)
  })

  it('fails when the listener could not send them', async () => {
    const { reply } = setup(`
      kettu.on('botChannel.reply', async () => { throw new Error('The chat takes no files') })
    `)
    await expect(reply()).rejects.toThrow('The chat takes no files')
  })

  it('gives a plugin that does not declare them the text alone, with what is missing', async () => {
    const { host, reply } = setup(
      `kettu.on('botChannel.reply', ({ payload }) => console.log('GOT ' + JSON.stringify(payload)))`,
      false,
    )
    await reply()
    await expect
      .poll(() => host.logs.find((line) => line.includes('GOT')))
      .toContain('{"body":"Here\\n\\n1 file could not be sent."}'.replaceAll('\n', '\\n'))
  })
})
