import { createContext } from 'react'

/** Whether the message is still being written, so a half-written block may not parse yet. */
export const LiveContext = createContext(false)

/**
 * Whether the reply is still being written, in its settled chunks too. What moves to say that
 * something is under way, as a card's marks do, rests once it is over.
 */
export const WritingContext = createContext(false)

/** The session of the agent's reply the markdown shows, whose shell blocks run; null elsewhere. */
export const ReplyContext = createContext<string | null>(null)

/**
 * Set within an outer Markdown link's text, where nested links or inline-code enhancements stay
 * plain so only the outer link handles pointer and keyboard interaction.
 */
export const InsideLink = createContext(false)

/** Set within a table's cells, where a long id shows only its first characters. */
export const InTable = createContext(false)
