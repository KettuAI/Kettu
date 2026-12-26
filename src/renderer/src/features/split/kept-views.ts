/** One session a pane has drawn. */
export interface KeptView {
  sessionId: string
  /** Its React key, another one each time the session is drawn from nothing. */
  key: string
  /** The `tick` it was last shown at. */
  used: number
}

/** The sessions a pane has drawn, in the order they were first drawn, so none moves in the page. */
export interface KeptViews {
  shown: string | null
  views: readonly KeptView[]
  /**
   * Counts the changes. It is part of the state and not of the module: React may work a change out
   * again from an older state, which has to come to the same keys.
   */
  tick: number
}

export const NO_VIEWS: KeptViews = { shown: null, views: [], tick: 0 }

/** Shows a session, drawn already or not, and lets go of the longest unseen ones past `keep`. */
export function showView(kept: KeptViews, sessionId: string | null, keep: number): KeptViews {
  const tick = kept.tick + 1
  const views = kept.views.map((view) =>
    view.sessionId === sessionId || view.sessionId === kept.shown ? { ...view, used: tick } : view,
  )
  if (sessionId !== null && !views.some((view) => view.sessionId === sessionId)) {
    views.push({ sessionId, key: `${sessionId}:${tick}`, used: tick })
  }
  const past = views
    .filter((view) => view.sessionId !== sessionId)
    .sort((a, b) => b.used - a.used)
    .slice(keep)
  return { shown: sessionId, views: views.filter((view) => !past.includes(view)), tick }
}

/** Lets go of the sessions `gone` names, all but the one shown. */
export function dropViews(kept: KeptViews, gone: (sessionId: string) => boolean): KeptViews {
  const views = kept.views.filter((view) => view.sessionId === kept.shown || !gone(view.sessionId))
  return views.length === kept.views.length ? kept : { ...kept, views, tick: kept.tick + 1 }
}
