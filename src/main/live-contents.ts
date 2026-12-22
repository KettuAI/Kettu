interface Destroyable {
  // Optional, since the focus logic and tests describe windows and pages by the parts they use.
  isDestroyed?(): boolean
}

/**
 * The page of `window` while both are alive, else null. A window can outlive its page as it closes,
 * and nearly every member of a destroyed window or page throws "Object has been destroyed", which
 * nothing in main catches. `kettu/no-unguarded-window-contents` sends every such read through here.
 */
export function liveContents<C extends Destroyable>(
  window: (Destroyable & { readonly webContents?: C | null }) | null | undefined,
): C | null {
  if (!window || window.isDestroyed?.()) return null
  const contents = window.webContents
  return contents && !contents.isDestroyed?.() ? contents : null
}
