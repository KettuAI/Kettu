// Which of the artifact viewer's tools fold into their menu when they do not all fit.

export interface FitTool {
  id: string
  /** Its width in pixels; 0 while it has not been laid out yet. */
  width: number
  /** It never folds. */
  stays: boolean
}

/** The room a tool takes beside its width: the gap to the next one. */
const GAP = 2
/** The room of a hairline between groups, counted once for every tool so a fit never overflows. */
const PADDING = 8

/**
 * The tools that go into the menu, the last ones first, so that the rest, the menu's own button
 * (`more`) and what always stands there (`rest`) fit in `room`. In the order they stand.
 */
export function fitTools({
  tools,
  room,
  rest,
  more,
}: {
  tools: readonly FitTool[]
  room: number
  rest: number
  more: number
}): string[] {
  let used = PADDING + rest + tools.reduce((sum, tool) => sum + tool.width + GAP, 0)
  if (used <= room) return []
  used += more
  const folded = new Set<string>()
  for (let i = tools.length - 1; i >= 0 && used > room; i--) {
    const tool = tools[i]!
    if (tool.stays) continue
    folded.add(tool.id)
    used -= tool.width + GAP
  }
  return tools.filter((tool) => folded.has(tool.id)).map((tool) => tool.id)
}
