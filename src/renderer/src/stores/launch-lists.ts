// What a launch reads beside the projects and sessions: Bots, tasks, routines, reminders, the inbox
// and the agents' options. The window shows without them when they take long, so until they are in,
// a number counted from them is too small and an empty view is not known to be empty.

import { create } from 'zustand'

/** How long launch waits for them after the first ones: this close behind, all is drawn only once. */
const TOGETHER_MS = 50
/** How long its cover stays for them, so that on most starts nothing comes in after it. */
const COVER_WAIT_MS = 300

interface LaunchListsStore {
  /** Whether launch has yet to choose what the window shows; rows drawn now would be drawn twice. */
  choosing: boolean
  /** Whether a launch still reads some of them, of the inbox the open messages. */
  reading: boolean
  /** Whether it still reads some of them, the finished messages of the inbox included. */
  readingInbox: boolean
  /** Whether the launch cover stays over the view launch chose, for them to come in beneath. */
  covered: boolean
}

export const useLaunchLists = create<LaunchListsStore>()(() => ({
  choosing: false,
  reading: false,
  readingInbox: false,
  covered: false,
}))

/** Whether they may still keep the cover. */
let awaited = false

/**
 * Follows the reads of a launch, each of which ends by itself, answered or not. Resolves once it
 * should show what it chose.
 */
export function followLaunchLists({
  first,
  beside,
  inbox,
}: {
  /** The projects and sessions, by which launch chooses what to show. */
  first: Promise<unknown>
  /** The lists beside them, but for the inbox. */
  beside: Promise<unknown>
  /** Its open messages, and all of them. */
  inbox: { open: Promise<unknown>; whole: Promise<unknown> }
}): Promise<void> {
  useLaunchLists.setState({ choosing: true, reading: true, readingInbox: true })
  awaited = true
  const lift = () => {
    awaited = false
    useLaunchLists.setState({ covered: false })
  }
  void Promise.allSettled([beside, inbox.whole]).then(() =>
    useLaunchLists.setState({ readingInbox: false }),
  )
  return new Promise((show) => {
    void Promise.allSettled([first]).then(() => {
      setTimeout(show, TOGETHER_MS)
      setTimeout(lift, COVER_WAIT_MS)
    })
    void Promise.allSettled([beside, inbox.open]).then(() => {
      useLaunchLists.setState({ reading: false })
      lift()
      show()
    })
  })
}

/** Launch shows what it chose. A cover still over it stays a moment while the lists come in. */
export function launchChose(covered: boolean): void {
  useLaunchLists.setState({ choosing: false, covered: covered && awaited })
}
