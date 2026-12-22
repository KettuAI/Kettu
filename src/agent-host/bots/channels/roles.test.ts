import { describe, expect, it } from 'vitest'
import type { PluginBotChannelRole } from '@shared/bot-channel-roles'
import { channelSender } from './roles'

const OWNER = { id: 'owner', title: { en: 'Owner' }, default: 'act' } as PluginBotChannelRole
const MEMBER = { id: 'member', title: { en: 'Member' }, default: 'ask' } as PluginBotChannelRole

const sender = (over: Partial<Parameters<typeof channelSender>[0]>) =>
  channelSender({
    bot: { channels: { ch: { enabled: true, access: { owner: 'act', member: 'ask' } } } },
    channelKey: 'ch',
    chatId: 'room',
    roles: [OWNER, MEMBER],
    pairing: false,
    paired: false,
    claimed: undefined,
    ...over,
  })

describe('who a channel message is from', () => {
  it('takes a sender the plugin gives no role for the owner only without any roles', () => {
    expect(sender({})).toEqual({ role: 'other', access: 'ignore' })
    expect(sender({ roles: [OWNER] }).role).toBe('owner')
    expect(sender({ claimed: 'owner' })).toEqual({ role: 'owner', access: 'act' })
  })

  it('believes no plugin about the owner of a channel people pair with', () => {
    expect(sender({ pairing: true, claimed: 'owner' }).role).toBe('other')
    expect(sender({ pairing: true, paired: true, claimed: 'member' }).role).toBe('owner')
  })
})
