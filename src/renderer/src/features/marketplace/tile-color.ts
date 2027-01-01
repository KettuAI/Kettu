// Deterministic tile color palette for named plugins, themes, cards, and accounts.
// Kept in a standalone module so lightweight surfaces such as `PluginTile` do not pull in the
// full Marketplace artwork and brand-mark catalog at startup.

const KETTU_PLUGIN_COLORS = [
  'var(--tile-violet)',
  'var(--tile-sky)',
  'var(--tile-teal)',
  'var(--tile-emerald)',
  'var(--tile-pink)',
  'var(--tile-cyan)',
  'var(--tile-amber)',
  'var(--tile-slate)',
]

/** The tile color a name or account always gets. */
export function tileColorFor(key: string): string {
  let hash = 0
  for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return KETTU_PLUGIN_COLORS[hash % KETTU_PLUGIN_COLORS.length]!
}
