// A card of an agent's reply as a browser shows it: in the frame of a plugin's own page, with the
// same policy and the same script ahead of the card's.

import { readFrameTheme, THEME_COLOR_TOKENS } from '../frame-theme'
import { frameDocument } from './document'

/** `card` is the assembled document of the card, which brings its own look. */
export function cardDocument(card: string, language: string): string {
  const theme = readFrameTheme(THEME_COLOR_TOKENS)
  return frameDocument(
    card,
    { view: '', params: {}, locale: language, theme, fit: false, card: true },
    '',
  )
}
