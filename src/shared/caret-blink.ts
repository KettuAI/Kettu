export interface CaretPart {
  /** Only the desktop app has it: a browser tells nothing of the system's caret. */
  caret?: {
    /**
     * How long in ms the text caret shows and hides when the system blinks it at its usual rate.
     * Null when it does not blink, blinks at another rate, or the system does not tell.
     */
    usualBlink(): Promise<number | null>
  }
}
