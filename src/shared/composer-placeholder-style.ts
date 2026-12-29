/**
 * CodeMirror theme rules for the composer's empty-box placeholder and inline Tab suggestion.
 *
 * Plain placeholders use `position: absolute` so an empty line has only one caret position at x=0
 * (preventing duplicate carets before and after the placeholder text on macOS), while suggestion
 * placeholders stay in inline flow so multi-line suggestions wrap naturally with the Tab keycap.
 */
export const COMPOSER_PLACEHOLDER_THEME = {
  // Cap wrapped empty-box suggestions to 4 lines so an unusually long guess never blows out the
  // composer height while the inline placeholder keeps the empty editor's caret one line tall.
  '.cm-line:has(.cm-suggestion)': {
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: '4',
    overflow: 'hidden',
  },
  // One line, cut with an ellipsis, so a long placeholder does not make the caret two lines tall.
  '.cm-placeholder': {
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'var(--text-placeholder)',
    // Let right-clicks on the placeholder hit the editable `.cm-content` underneath so an empty
    // composer stays editable for the native context menu.
    pointerEvents: 'none',
  },
  // Keep plain placeholders out of inline flow so an empty line has a single caret position at x=0.
  '.cm-placeholder:not(:has(.cm-suggestion))': {
    position: 'absolute',
  },
  // Inline flow lets long Tab suggestions wrap naturally across lines with the Tab keycap trailing
  // at the end of the text, without making the placeholder an inline-block box that stretches the
  // empty editor's native caret to multiple lines tall.
  '.cm-placeholder:has(.cm-suggestion)': {
    display: 'inline',
    overflow: 'visible',
    textOverflow: 'clip',
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
  },
  // A stashed draft being pointed at takes the two lines an empty box has, so nothing moves.
  '.cm-placeholder:has(.cm-stash-preview)': {
    whiteSpace: 'normal',
  },
  '.cm-stash-preview': {
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: '2',
    overflow: 'hidden',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  '.cm-suggestion': {
    display: 'inline',
  },
  '.cm-suggestion-text': {
    display: 'inline',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
} as const
