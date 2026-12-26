// The host's answers to the calls about side chats, and to the side questions the phone apps ask.

import type { SideContract } from '@shared/side-sessions'
import type { Handlers } from '../rpc'
import type { SessionManager } from '../sessions'
import { sideOverrides } from './sent-once'

export function sideHandlers(sessions: SessionManager): Pick<Handlers, keyof SideContract> {
  return {
    'sessions.sideAsk': ({
      sessionId,
      question,
      quote,
      agentId,
      model,
      effort,
      fast,
      mode,
      images,
      requestId,
    }) => {
      sessions.assertUserWritable(sessionId)
      const overrides = sideOverrides({ model, effort, fast })
      sessions.dropUnreadMark(sessionId)
      return sessions.sends.onceSame(sessionId, requestId, () =>
        sessions.sideAsk(
          sessionId,
          question,
          quote ?? null,
          agentId ?? null,
          mode ?? 'queue',
          images,
          overrides,
        ),
      )
    },
    'sessions.sideUnqueue': ({ sessionId, itemId }) => {
      sessions.assertUserWritable(sessionId)
      return sessions.sideUnqueue(sessionId, itemId)
    },
    'sessions.sideSteer': ({ sessionId, itemId }) => {
      sessions.assertUserWritable(sessionId)
      return sessions.sideSteer(sessionId, itemId)
    },
    'sessions.sideStop': ({ sessionId }) => {
      sessions.assertUserWritable(sessionId)
      return sessions.sideStop(sessionId)
    },
    'sessions.sideClear': ({ sessionId, undo }) => {
      sessions.assertUserWritable(sessionId)
      return sessions.sideClear(sessionId, undo === true)
    },
    'sessions.sideAgents': ({ sessionId }) => ({ agents: sessions.sideAgents(sessionId) }),
    'sessions.sides': ({ sessionId }) => sessions.sides.list(sessionId),
    'sessions.sideOpen': ({ sessionId }) => {
      sessions.assertUserWritable(sessionId)
      return sessions.sides.open(sessionId)
    },
    'sessions.sideAccess': ({ sessionId, access }) => {
      sessions.assertUserWritable(sessionId)
      return sessions.sides.setAccess(sessionId, access)
    },
    'sessions.sideMark': ({ sessionId, passage }) => {
      sessions.assertUserWritable(sessionId)
      return sessions.sides.mark(sessionId, passage)
    },
    'sessions.sideKeep': ({ sessionId }) => {
      sessions.assertUserWritable(sessionId)
      return sessions.sides.keep(sessionId)
    },
    'sessions.sideDigest': async ({ sessionId, language }) => {
      sessions.assertUserWritable(sessionId)
      return { text: await sessions.sides.digest(sessionId, language ?? 'English') }
    },
    'sessions.sideApart': ({ sessionId }) => {
      sessions.assertUserWritable(sessionId)
      return sessions.sides.apart(sessionId)
    },
  }
}
