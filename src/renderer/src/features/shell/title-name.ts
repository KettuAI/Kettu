// A name in the title row, and the field that renames it in place. Both have one box, so neither
// the words nor what follows them moves when the field opens or closes; its ring is drawn inside
// that box, where the button shows its hover fill. Both have one line height too, and the field
// gets its height from that alone: Chromium drops the line height of an input whose set height
// differs from it by a fraction of a pixel, as a zoom makes it, and the words would jump a pixel.
const BOX =
  'ks-title -mx-1 shrink-10 rounded-[7px] px-1 font-sans text-label leading-6.5 font-medium'

/** The name as a ghost button. */
export const TITLE_NAME = `${BOX} h-6.5 min-w-0 justify-start focus-visible:outline-[1.5px] focus-visible:-outline-offset-[1.5px] focus-visible:outline-edit-ring focus-visible:outline-solid active:not-aria-[haspopup]:scale-100`

/** The field over it. Give it the button's width as `minWidth`, so a shorter name keeps its place. */
export const TITLE_FIELD = `${BOX} field-sizing-content bg-transparent py-0 outline-[1.5px] -outline-offset-[1.5px] outline-edit-ring outline-solid selection:bg-edit-selection aria-invalid:outline-danger`
