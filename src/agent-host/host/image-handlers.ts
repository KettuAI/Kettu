// The host's answers to the calls about pictures: those the thread store keeps, and those of a
// reply that lie on the web.

import type { BinaryHttpTransport } from '../plugin-runtime/network'
import { RemoteImages } from '../remote-images'
import type { Handlers } from '../rpc'
import type { SessionManager } from '../sessions'

export function imageHandlers(
  transport: BinaryHttpTransport,
  userDataPath: string,
  sessions: SessionManager,
): Pick<Handlers, 'sessions.blob' | 'links.image' | 'links.cancelImage'> {
  const images = new RemoteImages({
    transport,
    userDataPath,
    hasSession: (sessionId) => sessions.has(sessionId),
  })
  return {
    'sessions.blob': async ({ sessionId, hash }) => {
      try {
        return await sessions.blob(sessionId, hash)
      } catch (error) {
        const picture = await images.read(sessionId, hash)
        if (!picture) throw error
        return picture
      }
    },
    'links.image': ({ sessionId, url, ask }) => images.load(sessionId, url, ask),
    'links.cancelImage': ({ sessionId, url }) => images.cancel(sessionId, url),
  }
}
