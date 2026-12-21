import { useEffect, useMemo, useState } from 'react'
import type { ArtifactChanges } from '@shared/artifact-changes'
import { shouldSuppressKeptLanding } from '@shared/artifact-scroll'
import type { ArtifactSummary, VersionSummary } from '@shared/artifacts'
import { changesOf, useChanges } from '@renderer/features/session/entries/artifact-changes'
import {
  landingTaken,
  setWalkAt,
  setWalkRange,
  useArtifactWalk,
  type OpenRequest,
} from '@renderer/stores/artifact-walk'
import { saveCamera } from '@renderer/stores/artifact-viewer'
import {
  askedPlaceOf,
  hasWalkChanges,
  landingOf,
  markVersions,
  placeOf,
  stepFrom,
  walkPlaces,
  walkRange,
  walks,
  type AskedPlace,
  type PlaceAsk,
  type WalkPlace,
  type WalkRange,
} from './change-walk'
import { useKeptPosition } from './positions'

/** Above this many versions in a range, every change is marked with the newest. */
const MARKED_STEPS = 8

export interface ChangeWalk {
  range: WalkRange
  changes: ArtifactChanges
  places: WalkPlace[]
  /** Whether the arrows step through the places. */
  steps: boolean
  at: number
  /** The version that last changed each place, by its key. */
  marks: ReadonlyMap<string, number>
  /** The pill was put away; the marks stay. */
  dismissed: boolean
  dismiss: () => void
}

// Below the page requests' numbers, so the two are told apart when the content says it is there.
let asks = 0

function askOf(place: AskedPlace, flash: boolean, open: boolean): PlaceAsk {
  return { ...place, seq: --asks, flash, open }
}

/**
 * The viewer's walk through what changed, by the one rule `walkRange` keeps, and where it lands, by
 * the one rule `landingOf` keeps: on what a card or a link asked for, on the start of a creation,
 * on the first change of an update card or of versions that came since the user last saw it, else
 * where this device left it. A version that arrives while viewing shows the pill and moves nothing.
 */
export function useChangeWalk({
  id,
  panel,
  summary,
  versions,
  ready,
  positioned,
  latest,
  hasSavedScroll = false,
}: {
  id: string
  /** The panel the viewer shows in, as landings name it. */
  panel: string
  summary: ArtifactSummary | null
  versions: VersionSummary[] | null
  /** Whether the content is on screen, so a landing can take place. */
  ready: boolean
  /** Whether something else asked where it opens, such as a page flipped to on a card. */
  positioned: boolean
  /** Whether the newest version is shown, not an earlier one or a deleted artifact. */
  latest: boolean
  /** Whether an exact in-memory scroll offset is ready to restore for this passive return. */
  hasSavedScroll?: boolean
}): {
  /** The last open request the viewer took. */
  request: OpenRequest | null
  /** A newer non-self version arrived while this viewer was open. */
  arrived: boolean
  walk: ChangeWalk | null
  /** The place the content is asked to bring into view, until `done`. */
  ask: PlaceAsk | null
  /** Whether the viewer landed for this opening or request, so where it is now is the user's. */
  landed: boolean
  done: (seq: number) => void
  step: (direction: 1 | -1, open: boolean) => void
} {
  const head = summary?.version ?? null
  // What the user had seen when this viewer opened it, before opening it marks it seen.
  const [opened, setOpened] = useState<{
    id: string
    head: number
    seen: number | null | undefined
  } | null>(null)
  if (summary && opened?.id !== id) setOpened({ id, head: summary.version, seen: summary.seen })
  const openedNow = opened?.id === id ? opened : null

  // A version that arrives while the viewer is open.
  const [arrived, setArrived] = useState<{ id: string; from: number; to: number } | null>(null)
  const [lastHead, setLastHead] = useState<{ id: string; head: number | null }>({ id, head })
  if (lastHead.id !== id || lastHead.head !== head) {
    const was = lastHead.head
    if (lastHead.id === id && was !== null && head !== null && head > was) {
      setArrived({ id, from: was, to: head })
    } else if (lastHead.id !== id) setArrived(null)
    setLastHead({ id, head })
  }
  const arrivedNow = arrived?.id === id ? arrived : null
  // Who wrote it is known once the versions are read again; until then it shows no pill.
  const arrivedBy = arrivedNow ? versions?.find((v) => v.version === arrivedNow.to) : undefined

  const landing = useArtifactWalk((s) => {
    const asked = s.landings[panel]
    return asked?.artifactId === id ? asked : null
  })
  const [asked, setAsked] = useState<OpenRequest | null>(null)
  if (landing && landing.seq !== asked?.seq) {
    setAsked(landing)
    // A newer ask counts from its card, not from a version that arrived before it.
    setArrived(null)
  }
  const askedNow = asked?.artifactId === id ? asked : null
  useEffect(() => {
    if (landing) landingTaken(panel, landing.seq)
  }, [landing, panel])

  const range = useMemo(
    () =>
      walkRange({
        head,
        openedAt: openedNow?.head ?? null,
        seenAtOpen: openedNow?.seen,
        source: askedNow?.source ?? null,
        asked: askedNow?.range ?? null,
        arrived: arrivedNow,
        // A version the user wrote, or one not yet known to be someone else's.
        arrivedOwn: arrivedNow !== null && (arrivedBy === undefined || arrivedBy.author === null),
      }),
    [head, openedNow, askedNow, arrivedNow, arrivedBy],
  )
  const rangeKey = range ? `${id}:${range.from}:${range.to}` : null

  const changes = useChanges(id, range?.from ?? null, range?.to ?? null, range !== null && latest)
  const places = useMemo(() => (changes ? walkPlaces(changes) : []), [changes])
  const hasChanges = changes ? hasWalkChanges(changes) : false

  // Each version's own changes in a range of several, for the version each place carries.
  const [stepsOf, setStepsOf] = useState<{
    key: string
    steps: (ArtifactChanges | null)[]
  } | null>(null)
  useEffect(() => {
    if (!range || !range.since || range.to - range.from > MARKED_STEPS || !latest) return
    let live = true
    const key = `${id}:${range.from}:${range.to}`
    const pairs = Array.from({ length: range.to - range.from }, (_, i) => range.from + i)
    void Promise.all(pairs.map((from) => changesOf(id, from, from + 1))).then((steps) => {
      if (live) setStepsOf({ key, steps })
    })
    return () => {
      live = false
    }
  }, [id, range, latest])
  const steps = stepsOf && stepsOf.key === rangeKey ? stepsOf.steps : null
  const marks = useMemo(
    () => (range && changes ? markVersions(range, changes, steps) : new Map<string, number>()),
    [range, changes, steps],
  )

  const [at, setAt] = useState<{ key: string | null; at: number }>({ key: null, at: 0 })
  const atNow = at.key === rangeKey ? at.at : 0
  const [dismissed, setDismissed] = useState<string | null>(null)
  // Whether the card's frame that opened the walk is ringed, which then follows the pill.
  const [ringed, setRinged] = useState<string | null>(null)

  const [ask, setAsk] = useState<PlaceAsk | null>(null)

  // Landing, once per opening and per request. A range still being compared waits for what
  // changed, and an opening from a list for where this device left it.
  const [landedFor, setLandedFor] = useState<string | null>(null)
  const landKey = `${id}:${askedNow?.seq ?? 'open'}`
  const source = askedNow?.source ?? null
  const suppressKept = shouldSuppressKeptLanding({
    hasSavedScroll,
    source,
    hasRequestedPlace: askedNow?.place != null,
    hasWalkChanges: range !== null && (changes === undefined || places.length > 0),
  })
  const fromList = !suppressKept && (source === null || source === 'list')
  const kept = useKeptPosition(id, fromList)
  const waitsForKept = fromList && kept === undefined
  if (
    ready &&
    landedFor !== landKey &&
    !(range && changes === undefined && latest) &&
    !waitsForKept
  ) {
    setLandedFor(landKey)
    // A page flipped to on a card says where it opens instead.
    const target =
      positioned && !askedNow
        ? null
        : landingOf({
            source,
            place: askedNow?.place ?? null,
            places,
            range,
            arrived: arrivedNow !== null,
            kept: suppressKept ? null : (kept?.place ?? null),
          })
    setRinged(null)
    if (target?.kind === 'start') {
      setAsk(askOf({ start: true }, false, false))
    } else if (target?.kind === 'change') {
      setAt({ key: rangeKey, at: target.index })
      setAsk(askOf(placeOf(places[target.index]!, range?.later == null), true, false))
    } else if (target?.kind === 'place') {
      const own = askedNow?.place != null
      // A frame this device left is kept only while it was open at reading size.
      const open = own ? (askedNow?.open ?? false) : target.place.kind === 'frame'
      if (target.index >= 0) setAt({ key: rangeKey, at: target.index })
      if (own && open && target.index >= 0) setRinged(rangeKey)
      // The camera this device left a canvas page at comes back with it.
      if (!own && kept?.camera && target.place.kind === 'page') {
        saveCamera(id, target.place.id, kept.camera)
      }
      setAsk(askOf(askedPlaceOf(target.place), own, open))
    }
  }

  const shown = !!range && hasChanges && latest && dismissed !== rangeKey
  // The change the pill is at, which the card that opened the viewer rings.
  const current = shown && ringed === rangeKey ? (places[atNow]?.key ?? null) : null
  useEffect(() => {
    setWalkAt(id, current)
  }, [id, current])
  useEffect(() => () => setWalkAt(id, null), [id])
  const shownFrom = shown ? range.from : null
  const shownTo = shown ? range.to : null
  useEffect(() => {
    setWalkRange(
      id,
      shownFrom !== null && shownTo !== null ? { from: shownFrom, to: shownTo } : null,
    )
  }, [id, shownFrom, shownTo])
  useEffect(() => () => setWalkRange(id, null), [id])

  const walk: ChangeWalk | null =
    range && changes && hasChanges && latest
      ? {
          range,
          changes,
          places,
          steps: walks(places),
          at: atNow,
          marks,
          dismissed: dismissed === rangeKey,
          dismiss: () => setDismissed(rangeKey),
        }
      : null

  return {
    request: askedNow,
    arrived: arrivedNow !== null && arrivedBy !== undefined && arrivedBy.author !== null,
    walk,
    ask,
    landed: landedFor === landKey,
    done: (seq) => setAsk((was) => (was?.seq === seq ? null : was)),
    step: (direction, open) => {
      if (!walk || places.length === 0) return
      const next = stepFrom(atNow, places.length, direction)
      setAt({ key: rangeKey, at: next })
      setAsk(askOf(placeOf(places[next]!, walk.range.later === null), true, open))
    },
  }
}
