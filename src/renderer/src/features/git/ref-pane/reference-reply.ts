import { createContext } from 'react'

/** How a thread of a pull request's tab is answered: where its reply is drafted, and how it is sent. */
export type ReferenceReply = (threadId: string) => {
  draftKey: string
  send: (body: string) => Promise<void>
}

export const ReferenceReplyContext = createContext<ReferenceReply | null>(null)
