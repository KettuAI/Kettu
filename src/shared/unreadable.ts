/** What a copy that was kept of damaged data held. */
export type UnreadableKind = 'sessions' | 'botRequests' | 'botHandoffs' | 'botRecords' | 'providers'

/** A file of the host that did not read whole, for the user to be told of once. */
export interface UnreadableNotice {
  id: string
  kind: UnreadableKind
  /** How many entries did not read; null when nothing of the file did. */
  entries: number | null
  /** The full path of the copy of the original, on the host's computer. */
  copy: string
  /** True when the original file itself could not be read and was left untouched. */
  untouched?: true
}

export const MAX_UNREADABLE_SEEN = 100
export const MAX_UNREADABLE_ID_CHARS = 300
