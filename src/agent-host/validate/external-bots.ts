// Checks the parameters of the methods about external Bots.

import {
  EXTERNAL_KEY_CHARS,
  isExternalColor,
  isExternalProvider,
  type ExternalBotContract,
  type ExternalProvider,
} from '@shared/external-bots'
import { BOT_NAME_CHARS } from '@shared/bots'
import { invalidParams } from '../errors'
import { fields, ID_CHARS, optionalFlag, optionalString, string, type Fields } from './fields'

const CONVERSATION_CHARS = 256

function provider(o: Fields): ExternalProvider {
  if (!isExternalProvider(o.provider)) throw invalidParams('provider is not a known service')
  return o.provider
}

const botId = (o: Fields): string => string(o, 'botId', ID_CHARS)

const connectId = (params: unknown): { connectId: string } => ({
  connectId: string(fields(params), 'connectId', ID_CHARS),
})

export const externalBotValidators: {
  [M in keyof ExternalBotContract]: (params: unknown) => ExternalBotContract[M]['params']
} = {
  'bots.externalOptions': (params) => ({ provider: provider(fields(params)) }),
  'bots.externalConnect': (params) => {
    const o = fields(params)
    const name = optionalString(o, 'name', BOT_NAME_CHARS)
    const apiKey = optionalString(o, 'apiKey', EXTERNAL_KEY_CHARS)
    if (o.color !== undefined && !isExternalColor(o.color)) {
      throw invalidParams('color is not a known color')
    }
    // A header holds it, so it has no spaces, line breaks or other than ASCII characters.
    if (apiKey !== undefined && !/^[\x21-\x7e]+$/.test(apiKey)) {
      throw invalidParams('apiKey has characters no key has')
    }
    return {
      provider: provider(o),
      ...(o.botId === undefined ? {} : { botId: botId(o) }),
      ...(name === undefined ? {} : { name }),
      ...(o.color === undefined ? {} : { color: o.color }),
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(optionalFlag(o, 'ownSignIn') ? { ownSignIn: true as const } : {}),
    }
  },
  'bots.externalConnectState': connectId,
  'bots.externalConnectCancel': connectId,
  'bots.externalConversations': (params) => ({ botId: botId(fields(params)) }),
  'bots.externalOpen': (params) => {
    const o = fields(params)
    return { botId: botId(o), conversation: string(o, 'conversation', CONVERSATION_CHARS) }
  },
  'bots.externalUpdate': (params) => {
    const o = fields(params)
    const receive = optionalFlag(o, 'receive')
    const revokeHandoff = optionalString(o, 'revokeHandoff', ID_CHARS)
    if (o.color !== undefined && o.color !== null && !isExternalColor(o.color)) {
      throw invalidParams('color is not a known color')
    }
    return {
      botId: botId(o),
      ...(receive === undefined ? {} : { receive }),
      ...(o.color === undefined ? {} : { color: o.color }),
      ...(revokeHandoff === undefined ? {} : { revokeHandoff }),
    }
  },
  'bots.externalRetry': (params) => ({ botId: botId(fields(params)) }),
}
