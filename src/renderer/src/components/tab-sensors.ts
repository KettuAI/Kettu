import { KeyboardSensor, PointerSensor } from '@dnd-kit/react'

const pointerDefaults = PointerSensor.defaults.activationConstraints

/** A press on a button a theme put inside the handle, such as a tab's close, picks nothing up. */
export const pressesInside: NonNullable<typeof PointerSensor.defaults.preventActivation> = (
  event,
  source,
) =>
  (event.target instanceof Element && event.target.closest('[data-kc-action]') !== null) ||
  PointerSensor.defaults.preventActivation?.(event, source) === true

const pressSensor = PointerSensor.configure({
  preventActivation: pressesInside,
  // A mouse press on a handle starts a drag at once by default, which swallows the tab's clicks;
  // the handle takes the constraints of a press anywhere else: 5 px of travel or a 200 ms hold.
  activationConstraints: (event, source) =>
    typeof pointerDefaults === 'function'
      ? pointerDefaults(event, Object.create(source, { handle: { value: undefined } }))
      : pointerDefaults,
})

/** For what only a pointer drags, since its keys do something else. */
export const pressSensors = [pressSensor]

/** For a strip of sortable tabs. Space picks a tab up; Enter stays the tab's own key for selecting it. */
export const tabSensors = [
  pressSensor,
  KeyboardSensor.configure({
    keyboardCodes: { ...KeyboardSensor.defaults.keyboardCodes, start: ['Space'] },
  }),
]
