import { useEffectEvent, useLayoutEffect, type RefObject } from 'react'

/**
 * Selects the whole name in a rename field as it appears, keeping the start in view when the
 * name is too long for the field so overflowing words do not scroll away.
 */
export function selectRenameText(input: HTMLInputElement): void {
  input.setSelectionRange(0, input.value.length, 'backward')
  input.scrollLeft = 0
}

/**
 * Selects a file's name up to its extension (or the whole name for folders and dotfiles),
 * keeping the start in view when the name overflows the field.
 */
export function selectFileRenameText(input: HTMLInputElement, isFolder: boolean): void {
  const dot = isFolder ? -1 : input.value.lastIndexOf('.')
  const end = dot > 0 ? dot : input.value.length
  input.setSelectionRange(0, end, 'backward')
  input.scrollLeft = 0
}

/** `selectRenameText` as the field appears, before its first paint. */
export function useRenameSelection(field: RefObject<HTMLInputElement | null>): void {
  const select = useEffectEvent(() => {
    if (field.current) selectRenameText(field.current)
  })
  useLayoutEffect(() => select(), [])
}
