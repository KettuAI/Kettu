// What the log says of the scripts that held up a frame. They are named by the bundle's own files
// and by the kind of call alone: the browser also gives an element's id, the address of its image
// and the names of functions that are not ours, and those can hold a title or a path.

import { ownScriptFile } from './app-scheme'
import { longFrameScript, MAX_FRAME_SCRIPTS, type LongFrameScript } from './perf'

/** One of `PerformanceLongAnimationFrameTiming.scripts`, which the DOM types leave out. */
export interface FrameScriptTiming {
  duration?: number
  forcedStyleAndLayoutDuration?: number
  invoker?: string
  invokerType?: string
  sourceURL?: string
  sourceFunctionName?: string
  sourceCharPosition?: number
}

export interface FrameScripts {
  /** Style and layout the scripts asked for while they ran, together. */
  forcedMs: number
  /** The slowest one, as `file:function`. */
  script?: string
  scripts: LongFrameScript[]
}

/** `BUTTON#save.onclick` as `BUTTON.onclick`; a script's address as the kind of call it was. */
function callerOf({ invoker = '', invokerType }: FrameScriptTiming): string | undefined {
  const event = /^([A-Za-z][\w-]*).*\.(on[\w:-]+)$/s.exec(invoker)
  if (event) return `${event[1]}.${event[2]}`
  return invoker.includes('/') ? invokerType : invoker || invokerType
}

export function frameScripts(timings: readonly FrameScriptTiming[], pageUrl: string): FrameScripts {
  let forcedMs = 0
  for (const { forcedStyleAndLayoutDuration = 0 } of timings) {
    forcedMs += forcedStyleAndLayoutDuration
  }
  const scripts = timings
    .toSorted((a, b) => (b.duration ?? 0) - (a.duration ?? 0))
    .slice(0, MAX_FRAME_SCRIPTS)
    .flatMap(
      (timing) =>
        longFrameScript({
          ms: timing.duration,
          forcedMs: timing.forcedStyleAndLayoutDuration || undefined,
          file: ownScriptFile(timing.sourceURL ?? '', pageUrl),
          pos: timing.sourceCharPosition,
          fn: timing.sourceFunctionName,
          by: callerOf(timing),
        }) ?? [],
    )
  const slowest = scripts[0]
  const script = [slowest?.file, slowest?.fn ?? slowest?.by].filter(Boolean).join(':').slice(0, 80)
  return { forcedMs: Math.round(forcedMs), ...(script && { script }), scripts }
}
