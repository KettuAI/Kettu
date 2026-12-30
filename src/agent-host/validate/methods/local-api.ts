// Parameter validators for the `localApi.*` methods.

import { isLocalApiMaxMode, type LocalApiSaveInput } from '@shared/local-api'
import { invalidParams } from '../../errors'
import { fields, none, optionalFlag } from '../fields'
import type { ValidatorsOf } from './types'

export const localApiValidators: ValidatorsOf<'localApi'> = {
  'localApi.status': none,
  'localApi.save': (params) => {
    const o = fields(params)
    const out: LocalApiSaveInput = {}
    const enabled = optionalFlag(o, 'enabled')
    if (enabled !== undefined) out.enabled = enabled
    if (o.port !== undefined) {
      if (o.port === null) {
        out.port = null
      } else if (
        typeof o.port === 'number' &&
        Number.isInteger(o.port) &&
        o.port >= 1024 &&
        o.port <= 65535
      ) {
        out.port = o.port
      } else {
        throw invalidParams('port must be null or an integer between 1024 and 65535')
      }
    }
    if (o.maxMode !== undefined) {
      if (!isLocalApiMaxMode(o.maxMode)) {
        throw invalidParams('maxMode must be read-only, auto, or full-access')
      }
      out.maxMode = o.maxMode
    }
    const allowSendToUserSessions = optionalFlag(o, 'allowSendToUserSessions')
    if (allowSendToUserSessions !== undefined) {
      out.allowSendToUserSessions = allowSendToUserSessions
    }
    return out
  },
  'localApi.rotateToken': none,
}
