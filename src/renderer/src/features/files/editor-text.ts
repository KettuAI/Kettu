// Text helpers for the Files pane's editor that need no editor, so they stay out of its chunk.

export {
  applyLineBreakEdits,
  dominantLineBreak,
  joinEditorLines,
  lineBreakOf,
  lineChange,
  preserveEditorLineBreaks,
  sameLineBreaks,
  splitEditorText,
  type LineBreak,
  type LineBreakEdit,
  type LineChange,
  type ParsedEditorText,
} from '@shared/editor-text'
