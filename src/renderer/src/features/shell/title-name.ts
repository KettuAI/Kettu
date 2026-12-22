// A name in the title row, and the field that renames it in place. Both have one box, so neither
// the words nor what follows them moves when the field opens or closes; its ring is drawn inside
// that box, where the button shows its hover fill.
const BOX = 'ks-title -mx-1 h-6.5 shrink-10 rounded-[7px] px-1 font-sans text-label font-medium'

/** The name as a ghost button. */
export const TITLE_NAME = `${BOX} min-w-0 justify-start focus-visible:outline-[1.5px] focus-visible:-outline-offset-[1.5px] focus-visible:outline-edit-ring focus-visible:outline-solid active:not-aria-[haspopup]:scale-100`

/** The field over it. Give it the button's width as `minWidth`, so a shorter name keeps its place. */
export const TITLE_FIELD = `${BOX} field-sizing-content bg-transparent py-0 leading-6.5 outline-[1.5px] -outline-offset-[1.5px] outline-edit-ring outline-solid selection:bg-edit-selection aria-invalid:outline-danger`
