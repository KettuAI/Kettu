// What Kettu's parts hand a template: small helpers for its data and its buttons.

import type { ThemedAction } from './active'

/** Only what is there: a missing value and an empty one read the same in a template. */
export const known = <T extends object>(values: T): { [K in keyof T]?: NonNullable<T[K]> } =>
  Object.fromEntries(
    Object.entries(values).filter(
      ([, value]) => value !== null && value !== undefined && value !== '',
    ),
  ) as { [K in keyof T]?: NonNullable<T[K]> }

/** A button Kettu offers and a template places. */
export interface PartButton {
  id: string
  label: string
  run: () => void
  main?: boolean
  danger?: boolean
  off?: boolean
}

export const buttonData = ({ id, label, main, danger, off }: PartButton) => ({
  id,
  label,
  main: main === true,
  danger: danger === true,
  off: off === true,
})

export const buttonAction =
  (buttons: readonly PartButton[]) =>
  (id: string): ThemedAction | null => {
    const button = buttons.find((one) => one.id === id)
    return button && !button.off ? button.run : null
  }

/** A translated sentence whose `<b>` marks only say what stands out. */
export const plain = (sentence: string): string => sentence.replace(/<\/?b>/g, '')
