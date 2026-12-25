import { cn } from '@renderer/lib/utils'

/**
 * The look every Git button shares: 28 px high, or 24 px in a row, an outline that is one whole
 * pixel, and no shadow. A menu's trigger takes it as its classes.
 */
export function gitButtonClass(primary: boolean, inRow = false): string {
  return cn(
    'rounded-(--git-button-radius) border shadow-none hover:shadow-none',
    inRow ? 'h-(--control-height-sm) px-2' : 'h-(--control-height)',
    primary ? 'border-transparent' : 'border-(--git-button-line) bg-(--git-well)',
  )
}
