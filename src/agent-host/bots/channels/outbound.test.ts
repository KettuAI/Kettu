import { expect, it } from 'vitest'
import { PluginRequestError } from '@shared/plugin-host'
import { ChannelOutbox } from './outbound'
import type { BotChannelPluginTransport } from './manager'
import type { InstalledBotChannel } from '../../plugins/service'

it('fails a confirmed text reply a listener refused, but not one still being sent', async () => {
  let answer = async () => ({ answers: [], errors: ['Channel unavailable'] })
  const outbox = new ChannelOutbox({
    hookReply: () => answer(),
  } as never as BotChannelPluginTransport)
  const item = { pluginId: 'chat', channel: { id: 'main' } } as InstalledBotChannel
  const event = { payload: { body: 'Ready' } }
  const confirmed = { ready: [], unsent: 0, confirm: true }
  await expect(outbox.reply(item, event, confirmed)).rejects.toThrow('Channel unavailable')
  answer = () => Promise.reject(new PluginRequestError({ code: 'timeout', message: 'late' }))
  await expect(outbox.reply(item, event, confirmed)).resolves.toBeUndefined()
})
