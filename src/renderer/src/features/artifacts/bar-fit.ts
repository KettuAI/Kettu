import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react'

/** What of the bar's words there is room for, from the first to give way to the last. */
export interface BarFit {
  /** When the version was made. */
  time: boolean
  /** The words of Present, Share and Export. */
  words: boolean
  /** The title in full, cut short, or only its kind's mark. */
  title: 'full' | 'cut' | 'none'
  /** "2 / 5" after the place. */
  count: boolean
  /** The arrow of the title's menu. */
  arrow: boolean
  /** The word of the chosen mode, which stays longer than anything but the ones after it. */
  mode: boolean
  /** The place, whose names the contents list has too. */
  place: boolean
  /** The kind's mark, whose menu goes to other artifacts. */
  mark: boolean
  /** Back, which the window's own corner has as well. */
  back: boolean
  /** "of 8" in the version while an earlier one shows. */
  of: boolean
  /** Room to expand the version slot to full save text ("Saving…" / "Saved as vN") without shifting siblings. */
  saveWords: boolean
}

/** The bar's parts in pixels as they would stand with every word in place. */
export interface BarSizes {
  room: number
  gap: number
  /** The modes, at the widest any chosen mode makes them. */
  modes: number
  /** The modes stand in the bar's middle; else they follow the left group. */
  centred: boolean
  /** The right group with its words, null where it never has them, and with icons alone. */
  rightWords: number | null
  rightIcons: number
  /** What the modes give the left group without the chosen one's word. */
  modeWord: number
  /** The left group's parts beside the title and the place, with the gaps between all of its parts. */
  fixed: number
  /** Back with its gap, and what an earlier version's "of 8" takes; 0 without. */
  back: number
  of: number
  /** What the time adds to the version. */
  time: number
  /** Trailing drag-room padding that transient save text can borrow without moving left siblings. */
  drags?: number
  /** Extra width full save text adds over the short version label. */
  save?: number
  /** The title's own words, and all around them; null beside a conversation, whose tab says it. */
  title: { words: number; around: number; mark: number; arrow: number } | null
  /** The place, of which the count is a part. */
  place: number
  count: number
  /** The least a title cut short shows. */
  leastTitle: number
  /** The least a place cut short takes. */
  leastPlace: number
}

const ALL: BarFit = {
  time: true,
  words: true,
  title: 'full',
  count: true,
  arrow: true,
  mode: true,
  place: true,
  mark: true,
  back: true,
  of: true,
  saveWords: true,
}
const GAP = 2

/**
 * The left group gives way in the order it can best do without: the time, the title's words, the
 * place's count, and then the place's name is cut short. The contents button and the version stay:
 * in a window so small that this is not enough, the chosen mode's word goes, then the place, the
 * kind's mark and Back.
 */
export function fitBar(s: BarSizes): BarFit {
  const half = (s.room - s.modes) / 2 - s.gap
  const words = s.rightWords !== null && s.rightWords <= half
  const right = words ? s.rightWords! : s.rightIcons
  const beside = s.room - s.modes - s.gap * 2 - right
  const left = s.centred ? Math.min(half, beside) : beside
  const title = s.title
  const all = s.fixed + s.place + (title ? title.around + title.words : 0)
  const saveWords = s.save === undefined || s.save <= Math.max(0, left - all) + (s.drags ?? 0)
  if (all <= left) return { ...ALL, time: all + s.time <= left, words, saveWords }
  if (title) {
    const spare = left - s.fixed - s.place - title.around
    if (spare >= Math.min(title.words, s.leastTitle)) {
      return { ...ALL, time: false, words, title: 'cut', saveWords }
    }
  }
  const fit: BarFit = { ...ALL, time: false, words, title: 'none', saveWords: false }
  // What is over once the place is as short as it gets.
  const least = Math.min(s.leastPlace, s.place - s.count)
  const place = left - s.fixed - (title?.mark ?? 0)
  fit.count = s.place <= place
  let over = least - place
  const give = (key: 'arrow' | 'mode' | 'place' | 'mark' | 'back' | 'of', px: number): void => {
    if (over <= 0 || px <= 0) return
    fit[key] = false
    over -= px
  }
  give('arrow', title?.arrow ?? 0)
  give('mode', s.modeWord)
  give('place', s.place > 0 ? least + GAP : 0)
  give('mark', title ? title.mark - title.arrow + GAP : 0)
  give('back', s.back)
  give('of', s.of)
  // A later one may have left room for the word again.
  if (over + s.modeWord <= 0) fit.mode = true
  return fit
}

/** The room in px at the default size under which Present, Share and Export go into More. */
const FOLD_PX = 360

const FIRST: BarFit = { ...ALL, time: false, words: false, title: 'cut', saveWords: false }

/** A width as the bar lays it out, on even pixels. */
const even = (px: number): number => Math.ceil(px / 2 - 0.01) * 2

/** The words the bar may show, by what they are; the ruler draws each to be measured. */
export type RulerKey =
  | 'title'
  | 'place'
  | 'sub'
  | 'count'
  | 'version'
  | 'versionOnly'
  | 'timed'
  | 'saving'
  | 'saved'
  | 'present'
  | `share-${string}`
  | 'export'
  | `mode-${string}`

/** Which words the bar's own width leaves room for, measured rather than guessed per language. */
export function useBarFit(state: {
  wide: boolean
  tight: boolean
  mode: string
  /** The title opens a menu, so an arrow follows it. */
  menu: boolean
  writer: boolean
  /** Which parts the left group has, standing or not. */
  has: { back: boolean; title: boolean; contents: boolean; place: boolean; faces: boolean }
}): {
  fit: BarFit
  /** Present, Share and Export are in More: the viewer is that narrow, or the window's buttons are. */
  tight: boolean
  bar: RefObject<HTMLDivElement | null>
  ruler: RefObject<HTMLSpanElement | null>
} {
  const { wide, mode, menu, writer, has } = state
  const [folded, setFolded] = useState(false)
  const tight = state.tight || folded
  const [fit, setFit] = useState(FIRST)
  const bar = useRef<HTMLDivElement>(null)
  const ruler = useRef<HTMLSpanElement>(null)
  const now = useRef(has)
  useLayoutEffect(() => {
    now.current = has
  })
  const measure = useCallback(() => {
    const el = bar.current
    const marks = ruler.current
    const [left, modes, right] = ['left', 'modes', 'right'].map((part) =>
      el?.querySelector<HTMLElement>(`:scope > [data-bar="${part}"]`),
    )
    if (!el || !marks || !left || !modes || !right || el.clientWidth === 0) return
    const said = new Map<string, number>()
    for (const mark of marks.querySelectorAll<HTMLElement>('[data-key]')) {
      said.set(mark.dataset.key!, mark.getBoundingClientRect().width)
    }
    const of = (key: RulerKey): number => said.get(key) ?? 0
    const widest = (kind: string): number =>
      Math.max(0, ...[...said].filter(([key]) => key.startsWith(kind)).map(([, px]) => px))
    const control = said.get('control') ?? 28
    setFolded(el.clientWidth < (FOLD_PX * control) / 28)
    const withWord = (px: number): number => even(8 + 16 + 6 + px + 8)

    // The right group: its three buttons with and without their words, the others as they stand.
    // Presence faces live strictly inside leftover space and never affect button layout or words.
    let rightWords = 0
    let rightIcons = 0
    let shown = 0
    for (const child of right.children) {
      const piece = child as HTMLElement
      if (piece.classList.contains('avs-bar__faces') || piece.offsetWidth === 0) continue
      const word =
        piece.dataset.word ?? piece.querySelector<HTMLElement>('[data-word]')?.dataset.word
      const style = getComputedStyle(piece)
      const own = piece.offsetWidth + parseFloat(style.marginLeft) + parseFloat(style.marginRight)
      shown += 1
      rightIcons += word ? control : own
      rightWords += word
        ? withWord(word === 'share' ? widest('share-') : of(word as RulerKey))
        : own
    }
    const gaps = Math.max(0, shown - 1) * GAP

    // The left group: what the title and the place take is worked out, the rest never changes.
    // Presence faces take only spare room and never shrink or move the title, place, or version.
    const { back, title: titled, contents, place: placed } = now.current
    const versionPx = of('version') > 0 ? even(12 + of('version')) : 0
    const others = [back ? control : 0, contents ? control : 0, versionPx].filter(Boolean)
    const parts = others.length + (titled ? 1 : 0) + (placed ? 1 : 0)
    const drags = parseFloat(getComputedStyle(left).paddingRight) || 0
    const fixed = others.reduce((sum, px) => sum + px, drags) + Math.max(0, parts - 1) * GAP
    const cap = said.get('cap') || Infinity
    const count = of('count') > 0 ? 5 + of('count') : 0
    const place = placed
      ? even(
          8 +
            of('place') +
            (of('sub') > 0 ? 5 + 12 + 5 + of('sub') : count) +
            (writer ? 5 + 16 : 0) +
            (5 + 12 + 6),
        )
      : 0
    const arrow = menu ? 8 + 12 : 0
    // The modes as they stand, their chosen word given back while it is away.
    const word = 6 + of(`mode-${mode}`)
    const modesNow =
      modes.offsetWidth + (wide || modes.querySelector('[data-word]') ? 0 : even(word))
    const next = fitBar({
      room: el.clientWidth,
      gap: parseFloat(getComputedStyle(el).columnGap) || 0,
      modes: modesNow + (wide ? 0 : even(widest('mode-') - of(`mode-${mode}`))),
      centred: !tight,
      rightWords: wide ? rightWords + gaps : null,
      rightIcons: rightIcons + gaps,
      // As wide as the longest makes them, so they give back the longest too, and to each side half
      // of it while they stand in the middle.
      modeWord: wide ? 0 : (6 + widest('mode-')) / (tight ? 1 : 2),
      fixed,
      back: back ? control + GAP : 0,
      of: of('versionOnly') > 0 ? versionPx - even(12 + of('versionOnly')) : 0,
      time: of('timed') > 0 ? even(12 + of('timed')) - even(12 + of('version')) : 0,
      drags,
      save:
        Math.max(of('saving'), of('saved')) > 0
          ? Math.max(0, even(12 + 14 + 4 + Math.max(of('saving'), of('saved'))) - versionPx)
          : 0,
      title: titled
        ? {
            words: even(of('title')),
            around: 4 + 22 + 8 + arrow + 8,
            mark: 4 + 22 + 4 + (menu ? 4 + 12 : 0),
            arrow: menu ? 4 + 12 : 0,
          }
        : null,
      place: Math.min(place, cap),
      count: of('sub') > 0 ? 0 : count,
      leastTitle: control * 2,
      leastPlace: control * 2.5,
    })
    setFit((was) =>
      (Object.keys(next) as Array<keyof BarFit>).every((key) => was[key] === next[key])
        ? was
        : next,
    )
  }, [wide, tight, mode, menu, writer])

  // Every render may bring other words; between them only the interface size can change theirs.
  useLayoutEffect(measure)
  useLayoutEffect(() => {
    const words = ruler.current?.firstElementChild
    if (!words) return
    const observer = new ResizeObserver(measure)
    observer.observe(words)
    if (bar.current) observer.observe(bar.current)
    return () => observer.disconnect()
  }, [measure])
  return { fit, tight, bar, ruler }
}
