import { describe, expect, it, vi } from 'vitest'
import { PluginRequestError, type PluginHookReply } from '@shared/plugin-host'
import { botChannelTrigger, PLUGIN_BOT_CHANNEL_EVENTS } from '@shared/plugin-bot-channels'
import type { OutboundFile } from '../../plugin-runtime/outbound-files'
import type { InstalledBotChannel } from '../../plugins/service'
import type { BotChannelPluginTransport } from './manager'
import { ChannelOutbox } from './outbound'

const item = {
  pluginId: 'chat',
  channel: { id: 'main', capabilities: { outboundFiles: true } },
} as InstalledBotChannel
const event = { payload: { body: 'Ready' } }
const file = { name: 'a.txt', bytes: new Uint8Array(1) } as OutboundFile
const confirmed = { ready: [], unsent: 0, confirm: true }
const timeout = () => new PluginRequestError({ code: 'timeout', message: 'late' })

function setup(answer: () => Promise<PluginHookReply> = async () => ({ answers: [], errors: [] })) {
  const deliver = vi.fn(async () => {})
  const hookReply = vi.fn<(...args: unknown[]) => Promise<PluginHookReply>>(() => answer())
  const log = vi.fn()
  const plugins = {
    deliver,
    hookReply,
    lendFiles: (_id: string, _files: unknown, use: (refs: unknown[]) => unknown) =>
      use([{ name: 'a.txt', handle: 'h1' }]),
  } as never as BotChannelPluginTransport
  return { outbox: new ChannelOutbox(plugins, log), plugins, deliver, hookReply, log }
}

describe('a reply the plugin is waited for', () => {
  it('asks the reply listeners, for as long as an action', async () => {
    const { outbox, deliver, hookReply } = setup()
    await expect(outbox.reply(item, event, confirmed)).resolves.toBeUndefined()
    expect(hookReply.mock.calls).toEqual([
      ['chat', botChannelTrigger('main'), PLUGIN_BOT_CHANNEL_EVENTS.reply, event, 'action'],
    ])
    expect(deliver).not.toHaveBeenCalled()
  })

  it('fails with what a listener threw, or with what the request failed with', async () => {
    const threw = setup(async () => ({ answers: [], errors: ['Channel unavailable', 'Later'] }))
    await expect(threw.outbox.reply(item, event, confirmed)).rejects.toThrow('Channel unavailable')
    const crashed = new PluginRequestError({ code: 'crashed', message: 'The plugin stopped' })
    for (const error of [crashed, new Error('No plugin host')]) {
      const failing = setup(() => Promise.reject(error))
      await expect(failing.outbox.reply(item, event, confirmed)).rejects.toBe(error)
    }
  })

  it('counts a reply still being sent as sent, and logs it', async () => {
    const { outbox, log } = setup(() => Promise.reject(timeout()))
    await expect(outbox.reply(item, event, confirmed)).resolves.toBeUndefined()
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('chat'))
  })

  it('says in the text what cannot go with it', async () => {
    const { outbox, hookReply } = setup()
    await outbox.reply(item, event, { ...confirmed, unsent: 2 })
    const sent = hookReply.mock.calls[0]?.[3] as typeof event
    expect(sent.payload.body).toBe('Ready\n\n2 files could not be sent.')
  })

  it('waits for a channel that sends no files too, and says what stays behind', async () => {
    const { outbox, hookReply } = setup()
    const channel = { ...item.channel, capabilities: { outboundFiles: false } }
    await outbox.reply({ ...item, channel } as InstalledBotChannel, event, {
      ...confirmed,
      ready: [file],
    })
    const payload = { body: 'Ready\n\n1 file could not be sent.' }
    expect(hookReply.mock.calls[0]?.slice(3)).toEqual([{ payload }, 'action'])
  })

  it('lends the files, and does not count one still uploading as sent', async () => {
    const files = { ...confirmed, ready: [file] }
    const { outbox, hookReply } = setup()
    await outbox.reply(item, event, files)
    const payload = { body: 'Ready', files: [{ name: 'a.txt', handle: 'h1' }] }
    expect(hookReply.mock.calls[0]?.[3]).toEqual({ payload })
    const slow = setup(() => Promise.reject(timeout()))
    await expect(slow.outbox.reply(item, event, files)).rejects.toThrow('late')
  })

  it.each([
    ['no files are named', undefined],
    ['it is not confirmed', { ready: [], unsent: 1 }],
  ])('only hands the reply over when %s', async (_why, files) => {
    const { outbox, deliver, hookReply } = setup()
    await outbox.reply(item, event, files)
    expect(deliver).toHaveBeenCalledOnce()
    expect(hookReply).not.toHaveBeenCalled()
  })

  it('only hands it over to a transport that cannot be asked', async () => {
    const { plugins, deliver } = setup()
    const outbox = new ChannelOutbox({ ...plugins, hookReply: undefined })
    await outbox.reply(item, event, confirmed)
    expect(deliver).toHaveBeenCalledOnce()
  })
})
