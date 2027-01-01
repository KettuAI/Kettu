// Tells the log, once for each load of the page, when what the launch came to show was there: a
// session with its messages drawn, or New session with its editor taking input. The launch cover
// lifts well before that, as soon as it is known what to show.

import { useEffect } from 'react'
import type { LaunchContent } from '@shared/perf'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'
import { placeOf, useViewStore } from '@renderer/stores/view'

/** What the launch came to show, from the lifting of the cover until its content is told. */
let launch: { place: string; stopWatching(): void } | null = null
let content: LaunchContent | null = null
let over = false

/** By its kind and session alone, which is all that a switch changes. */
function shownPlace(): string {
  const place = placeOf(useViewStore.getState())
  return `${place.kind}/${'sessionId' in place ? place.sessionId : ''}`
}

function finish(): void {
  over = true
  launch?.stopWatching()
  launch = null
}

/** The launch cover has lifted. A page that hides before its content is there draws none of it. */
export function launchCoverLifted(): void {
  if (over || launch) return
  if (isPageHidden()) return finish()
  launch = { place: shownPlace(), stopWatching: subscribePageVisibility(finish) }
  tell()
}

/** For the component that draws the content, which passes `ready` once it no longer hides it. */
export function useLaunchContent(shown: LaunchContent, ready = true): void {
  useEffect(() => {
    if (!ready || over) return
    content ??= shown
    tell()
  }, [shown, ready])
}

function tell(): void {
  if (!launch || !content) return
  const shown = content
  // The frame after the next begins once the next one, which has the content, is drawn.
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (!launch) return
      const { place } = launch
      finish()
      if (shownPlace() !== place) return
      if (shown === 'new' && !takesInput()) return
      window.kettu.diagnostics.recordPerf([
        {
          cat: 'launch',
          at: Date.now(),
          shown,
          ms: Math.round(performance.now()),
          view: placeOf(useViewStore.getState()).kind,
        },
      ])
    }),
  )
}

function takesInput(): boolean {
  const { activeElement } = document
  return activeElement instanceof HTMLElement && activeElement.isContentEditable
}
