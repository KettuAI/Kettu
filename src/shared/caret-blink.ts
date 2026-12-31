export interface CaretEvents {
  'caret:usual-blink-changed': number | null
}

export interface CaretPart {
  /** Only the desktop app has it: a browser tells nothing of the system's caret. */
  caret?: {
    /**
     * How long in ms the text caret shows and hides when the system blinks it at its usual rate.
     * Null when it does not blink, blinks at another rate, or the system does not tell. It is what
     * the system last told; asking has it read again, and `onUsualBlinkChanged` hears of a change.
     */
    usualBlink(): Promise<number | null>
    onUsualBlinkChanged(listener: (ms: number | null) => void): () => void
  }
}
