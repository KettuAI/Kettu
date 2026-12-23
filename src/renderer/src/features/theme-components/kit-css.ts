// How the ready-made shapes look. Every selector weighs nothing, so a theme's own rule always wins,
// and the colors are custom properties a theme can set on any element around them.

export const KIT_CSS = `
:where([data-kc]) {
  min-width: 0;
  --k-ok: color-mix(in srgb, var(--ink) 62%, transparent);
  --k-mid: color-mix(in srgb, var(--ink) 62%, transparent);
  --k-high: var(--warning);
  --k-full: var(--danger);
  --k-track: color-mix(in srgb, var(--ink) 15%, transparent);
}
:where([data-kc='settings.frame']) { position: relative; display: flex; box-sizing: border-box; width: min(1060px * var(--ui-scale), calc(100% - 64px)); height: calc(100% - 112px); overflow: hidden; background: var(--panel); }
@media (max-width: 759px) { :where([data-kc='settings.frame']) { width: calc(100% - 24px); height: calc(100% - 88px); } }
:where([data-kc='settings.frame'][data-phone-view]) { width: 100%; height: 100%; }
:where([data-kc='ui.segmented']) { grid-template-columns: none; max-width: 100%; overflow-x: auto; scrollbar-width: none; }
:where([data-kc] [data-kc-folded]) { display: none !important; }
:where([data-kc-measuring] .k-part) { flex-shrink: 0 !important; }
:where([data-kc] [data-kc-action]) { cursor: default; user-select: none; }
:where([data-kc] [data-kc-action]):focus-visible {
  outline: var(--border-width-focus) solid var(--ring);
  outline-offset: 1px;
}
:where(.k-part) { display: inline-flex; min-width: 0; }
:where(.k-part:has(> [data-kc-part] > .k-block)) { display: block; }
:where(.k-space) { flex: 1 1 0; min-width: 0; }
:where(.k-icon) { flex: none; width: calc(var(--k-size) * 1px * var(--ui-scale)); height: calc(var(--k-size) * 1px * var(--ui-scale)); }
:where(.k-ring, .k-arc) { flex: none; width: calc(var(--k-size) * 1px * var(--ui-scale)); fill: none; stroke-linecap: round; }
:where(.k-ring, .k-arc, .k-spark, .k-bar, .k-steps) { --k-color: var(--k-ok); }
:where([data-level='mid']) { --k-color: var(--k-mid); }
:where([data-level='high']) { --k-color: var(--k-high); }
:where([data-level='full']) { --k-color: var(--k-full); }
:where(.k-track) { stroke: var(--k-track); }
:where(.k-value) { stroke: var(--k-color); transition: stroke-dasharray var(--duration-base) var(--ease-standard); }
:where(.k-bar) { position: relative; display: inline-block; flex: none; overflow: hidden; width: calc(var(--k-width) * 1px * var(--ui-scale)); height: calc(var(--k-height) * 1px * var(--ui-scale)); border-radius: 99px; background: var(--k-track); }
:where(.k-bar[data-fill]) { flex: 1 1 0; width: auto; min-width: 0; }
:where(.k-bar) > :where(i) { position: absolute; inset: 0; border-radius: inherit; background: var(--k-color); transform-origin: left; transition: transform var(--duration-base) var(--ease-standard); }
:where(.k-steps) { display: flex; gap: 2px; height: calc(8px * var(--ui-scale)); }
:where(.k-steps) > :where(i) { flex: 1 1 0; min-width: 1px; border-radius: 1px; background: var(--k-track); }
:where(.k-steps) > :where(i[data-on]) { background: var(--k-color); }
:where(.k-spark) { flex: none; overflow: visible; width: calc(var(--k-width) * 1px * var(--ui-scale)); height: calc(var(--k-height) * 1px * var(--ui-scale)); fill: none; stroke: var(--k-color); stroke-linecap: round; stroke-linejoin: round; }
`
