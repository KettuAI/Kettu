import { emitAppEvent } from '@renderer/app/events'
import { useBotsStore } from '@renderer/stores/bots'
import { useLaunchLists } from '@renderer/stores/launch-lists'
import type { BoxText } from './use-prompt-box'

const botsToCome = (): boolean =>
  useLaunchLists.getState().reading && !useBotsStore.getState().loaded

/**
 * For a message to a handle no Bot is known by: while a launch still reads the Bots it is held, and
 * its composer sends it once they are in, unless the text changes first. Tells whether it is held.
 */
export function holdForBots(sessionId: string, source: BoxText): boolean {
  if (!botsToCome()) return false
  const { text } = source
  const stop = useBotsStore.subscribe(() => {
    if (botsToCome()) return
    stop()
    if (source.text === text) emitAppEvent({ kind: 'send-composer', sessionId, paneId: null })
  })
  return true
}
