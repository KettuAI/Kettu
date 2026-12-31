// Non-color theme value tokens: shape, elevation, blur, type scale, density, motion, and
// component slots. Color tokens stay in THEME_TOKENS in src/shared/themes.ts.

export type ThemeTokenSpec =
  | { kind: 'length'; min: number; max: number; default: number } // px
  | { kind: 'number'; min: number; max: number; default: number }
  | { kind: 'enum'; values: readonly string[]; default: string }
  | { kind: 'shadow'; default: string }

export const THEME_VALUE_TOKENS: Readonly<Record<string, ThemeTokenSpec>> = {
  // Shape: base radius and steps.
  radius: { kind: 'length', min: 0, max: 24, default: 6 },
  'radius-xs': { kind: 'length', min: 0, max: 12, default: 2 },
  'radius-sm': { kind: 'length', min: 0, max: 16, default: 4.2 },
  'radius-md': { kind: 'length', min: 0, max: 18, default: 4.8 },
  'radius-lg': { kind: 'length', min: 0, max: 24, default: 6 },
  'radius-tile': { kind: 'length', min: 0, max: 24, default: 7.2 },
  'radius-xl': { kind: 'length', min: 0, max: 28, default: 9.6 },
  'radius-2xl': { kind: 'length', min: 0, max: 32, default: 12 },
  'radius-card': { kind: 'length', min: 0, max: 32, default: 12 },
  'radius-modal': { kind: 'length', min: 0, max: 32, default: 12 },
  'radius-dialog': { kind: 'length', min: 0, max: 32, default: 16 },
  'radius-segments': { kind: 'length', min: 0, max: 24, default: 8 },
  'radius-segment': { kind: 'length', min: 0, max: 20, default: 6 },
  'radius-pill': { kind: 'length', min: 0, max: 9999, default: 9999 },

  // Shape: border widths.
  hairline: { kind: 'length', min: 0, max: 3, default: 1 },
  'border-width': { kind: 'length', min: 0, max: 4, default: 1 },
  'border-width-strong': { kind: 'length', min: 0, max: 4, default: 1.5 },
  'border-width-focus': { kind: 'length', min: 0, max: 4, default: 1.5 },

  // Elevation / shadows.
  'elevation-card': {
    kind: 'shadow',
    default: '0 1px 1px -1px rgb(0 0 0 / 10%), 0 1px 2px rgb(0 0 0 / 5%)',
  },
  'elevation-control': {
    kind: 'shadow',
    default: '0 1px 1px -1px rgb(0 0 0 / 10%), 0 1px 2px rgb(0 0 0 / 5%)',
  },
  'elevation-control-hover': {
    kind: 'shadow',
    default: '0 1px 1px -1px rgb(0 0 0 / 12%), 0 1px 2px rgb(0 0 0 / 6%)',
  },
  'elevation-raised': {
    kind: 'shadow',
    default: '0 1px 1px -1px rgb(0 0 0 / 10%), 0 1px 2px rgb(0 0 0 / 5%)',
  },
  'elevation-float': {
    kind: 'shadow',
    default: '0 1px 2px rgb(0 0 0 / 5%), 0 10px 24px -10px rgb(0 0 0 / 14%)',
  },
  'elevation-popover': {
    kind: 'shadow',
    default: '0 12px 28px -10px rgb(0 0 0 / 16%), 0 1px 2px rgb(0 0 0 / 5%)',
  },
  'elevation-dialog': {
    kind: 'shadow',
    default: '0 24px 56px -16px rgb(0 0 0 / 22%), 0 1px 2px rgb(0 0 0 / 5%)',
  },
  'elevation-toast': {
    kind: 'shadow',
    default:
      '0 0 0 1px rgb(0 0 0 / 8%), 0 2px 5px -1px rgb(0 0 0 / 7%), 0 12px 22px -8px rgb(0 0 0 / 9%), 0 26px 40px -20px rgb(0 0 0 / 16%)',
  },
  'elevation-primary': {
    kind: 'shadow',
    default: '0 2px 4px rgb(0 0 0 / 10%)',
  },
  'elevation-thumb': {
    kind: 'shadow',
    default: '0 1px 3px rgb(0 0 0 / 22%)',
  },
  'elevation-sunk': {
    kind: 'shadow',
    default: '0 0 #0000',
  },
  'elevation-sheet': {
    kind: 'shadow',
    default: '0 0 #0000',
  },
  'elevation-tray-pop': {
    kind: 'shadow',
    default: '0 -14px 32px -16px rgb(0 0 0 / 22%)',
  },
  'elevation-attention': {
    kind: 'shadow',
    default: '0 16px 36px -22px rgb(30 45 70 / 25%)',
  },

  // Backdrop blur (system prefers-reduced-transparency overrides these to 0).
  'blur-surface': { kind: 'length', min: 0, max: 40, default: 0 },
  'blur-sidebar': { kind: 'length', min: 0, max: 40, default: 0 },
  'blur-overlay': { kind: 'length', min: 0, max: 40, default: 0 },
  'blur-subtle': { kind: 'length', min: 0, max: 40, default: 6 },
  'blur-medium': { kind: 'length', min: 0, max: 40, default: 12 },
  'blur-strong': { kind: 'length', min: 0, max: 40, default: 18 },

  // Typography: step ratios, line heights, letter spacing (em), and weights.
  // Base text size and code font size remain user settings and are never tokens here.
  'type-scale-display': { kind: 'number', min: 0.75, max: 1.5, default: 1 },
  'type-scale-heading': { kind: 'number', min: 0.8, max: 1.4, default: 1 },
  'type-scale-small': { kind: 'number', min: 0.8, max: 1.2, default: 1 },
  'type-scale-caption': { kind: 'number', min: 0.8, max: 1.25, default: 1 },
  'type-ratio-h1': { kind: 'number', min: 1.05, max: 2.2, default: 1.3333 },
  'type-ratio-h2': { kind: 'number', min: 1, max: 1.8, default: 1.1 },
  'type-ratio-h3': { kind: 'number', min: 0.95, max: 1.5, default: 1 },
  'type-ratio-prose-muted': { kind: 'number', min: 0.75, max: 1, default: 0.88 },
  'line-height-ui': { kind: 'number', min: 1.15, max: 1.8, default: 1.4 },
  'line-height-prose': { kind: 'number', min: 1.25, max: 2.1, default: 1.65 },
  'line-height-prose-user': { kind: 'number', min: 1.2, max: 2, default: 1.55 },
  'line-height-code': { kind: 'number', min: 1.2, max: 2.2, default: 1.7 },
  'line-height-heading': { kind: 'number', min: 1.05, max: 1.7, default: 1.4 },
  'line-height-title': { kind: 'number', min: 1.05, max: 1.6, default: 1.2 },
  'line-height-tight': { kind: 'number', min: 1, max: 1.6, default: 1.35 },
  'letter-spacing-ui': { kind: 'number', min: -0.04, max: 0.08, default: 0 },
  'letter-spacing-prose': { kind: 'number', min: -0.04, max: 0.08, default: 0 },
  'letter-spacing-heading': { kind: 'number', min: -0.05, max: 0.08, default: 0 },
  'letter-spacing-title': { kind: 'number', min: -0.06, max: 0.08, default: 0 },
  'letter-spacing-code': { kind: 'number', min: -0.04, max: 0.1, default: 0 },
  'weight-normal': { kind: 'number', min: 300, max: 500, default: 400 },
  'weight-medium': { kind: 'number', min: 400, max: 650, default: 500 },
  'weight-semibold': { kind: 'number', min: 500, max: 750, default: 600 },
  'weight-bold': { kind: 'number', min: 600, max: 900, default: 700 },

  // Density: row and control heights, and spacing multiplier.
  'spacing-scale': { kind: 'number', min: 0.75, max: 1.5, default: 1 },
  'row-height': { kind: 'length', min: 24, max: 48, default: 32 },
  'sidebar-row-height': { kind: 'length', min: 24, max: 44, default: 30 },
  'control-height': { kind: 'length', min: 22, max: 40, default: 28 },
  'control-height-sm': { kind: 'length', min: 20, max: 36, default: 24 },
  'control-height-lg': { kind: 'length', min: 28, max: 48, default: 36 },
  'button-height': { kind: 'length', min: 24, max: 44, default: 32 },
  'card-header': { kind: 'length', min: 28, max: 56, default: 40 },
  'top-bar': { kind: 'length', min: 40, max: 68, default: 44 },
  'sheet-gap': { kind: 'length', min: 0, max: 20, default: 8 },
  'composer-min': { kind: 'length', min: 40, max: 120, default: 56 },

  // Motion: duration multiplier, easing, and no-motion switch.
  // System prefers-reduced-motion and Settings > Reduce motion always override these.
  'motion-scale': { kind: 'number', min: 0, max: 3, default: 1 },
  'motion-easing': {
    kind: 'enum',
    values: [
      'cubic-bezier(0.2, 0.8, 0.2, 1)',
      'cubic-bezier(0.22, 1, 0.36, 1)',
      'cubic-bezier(0.16, 1, 0.3, 1)',
      'cubic-bezier(0.165, 0.84, 0.44, 1)',
      'cubic-bezier(0.4, 0, 0.2, 1)',
      'ease',
      'ease-out',
      'ease-in-out',
      'linear',
    ],
    default: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
  },
  'motion-none': { kind: 'enum', values: ['off', 'on'], default: 'off' },

  // Component slots: message (user bubble and agent reply area).
  'message-user-radius': { kind: 'length', min: 0, max: 32, default: 12 },
  'message-user-padding-x': { kind: 'length', min: 0, max: 32, default: 14 },
  'message-user-padding-y': { kind: 'length', min: 0, max: 24, default: 8 },
  'message-user-border-width': { kind: 'length', min: 0, max: 4, default: 0 },
  'message-user-shadow': { kind: 'shadow', default: 'none' },
  'message-agent-radius': { kind: 'length', min: 0, max: 32, default: 0 },
  'message-agent-padding-x': { kind: 'length', min: 0, max: 32, default: 0 },
  'message-agent-padding-y': { kind: 'length', min: 0, max: 24, default: 0 },
  'message-agent-border-width': { kind: 'length', min: 0, max: 4, default: 0 },
  'message-agent-shadow': { kind: 'shadow', default: 'none' },

  // Component slots: link.
  'link-weight': { kind: 'number', min: 300, max: 700, default: 400 },
  'link-underline': { kind: 'enum', values: ['always', 'hover', 'none'], default: 'always' },
  'link-underline-width': { kind: 'length', min: 0, max: 4, default: 1 },
  'link-underline-offset': { kind: 'length', min: 0, max: 8, default: 3 },
  'link-icon-radius': { kind: 'length', min: 0, max: 12, default: 3 },

  // Component slots: code block.
  'code-block-radius': { kind: 'length', min: 0, max: 24, default: 9.6 },
  'code-block-border-width': { kind: 'length', min: 0, max: 4, default: 0.5 },
  'code-block-header-height': { kind: 'length', min: 24, max: 48, default: 32 },
  'code-block-shadow': { kind: 'shadow', default: 'none' },

  // Component slots: composer.
  'composer-radius': { kind: 'length', min: 0, max: 32, default: 16 },
  'composer-border-width': { kind: 'length', min: 0, max: 4, default: 0.5 },
  'composer-shadow': {
    kind: 'shadow',
    default:
      '0 0 0 0.5px rgb(0 0 0 / 6%), 0 1px 1px -1px rgb(0 0 0 / 10%), 0 1px 2px 0 rgb(0 0 0 / 5%)',
  },

  // Component slots: sidebar.
  'sidebar-item-radius': { kind: 'length', min: 0, max: 20, default: 8 },

  // Component slots: tabs.
  'tab-height': { kind: 'length', min: 22, max: 44, default: 28 },
  'tab-radius': { kind: 'length', min: 0, max: 20, default: 8 },
  'tab-active-shadow': {
    kind: 'shadow',
    default:
      '0 0 0 1px rgb(0 0 0 / 10%), 0 1px 2px rgb(0 0 0 / 4%), 0 2px 4px -2px rgb(0 0 0 / 6%)',
  },

  // Component slots: buttons.
  'button-radius': { kind: 'length', min: 0, max: 24, default: 9.6 },
  'button-radius-sm': { kind: 'length', min: 0, max: 20, default: 7 },
  'button-font-weight': { kind: 'number', min: 300, max: 700, default: 500 },
  'button-shadow': { kind: 'shadow', default: 'none' },

  // Component slots: switches.
  'switch-width': { kind: 'length', min: 24, max: 48, default: 32 },
  'switch-height': { kind: 'length', min: 14, max: 28, default: 20 },
  'switch-radius': { kind: 'length', min: 0, max: 9999, default: 6 },
  'switch-thumb-radius': { kind: 'length', min: 0, max: 9999, default: 4.5 },
  'switch-thumb-shadow': { kind: 'shadow', default: '0 1px 3px rgb(0 0 0 / 22%)' },

  // Component slots: scrollbars. auto draws Kettu's own bar, thin the system's, none hides it.
  'scrollbar-size': { kind: 'length', min: 4, max: 18, default: 10 },
  'scrollbar-size-tight': { kind: 'length', min: 4, max: 18, default: 8 },
  'scrollbar-inset': { kind: 'length', min: 0, max: 6, default: 2 },
  'scrollbar-thumb-size': { kind: 'length', min: 2, max: 14, default: 4 },
  'scrollbar-thumb-size-hover': { kind: 'length', min: 2, max: 14, default: 8 },
  'scrollbar-radius': { kind: 'length', min: 0, max: 9999, default: 9999 },
  'scrollbar-width': { kind: 'enum', values: ['auto', 'thin', 'none'], default: 'auto' },

  // Component slots: subagent results.
  'subagent-radius': { kind: 'length', min: 0, max: 24, default: 10 },
  'subagent-shadow': {
    kind: 'shadow',
    default:
      '0 0 0 0.5px rgb(0 0 0 / 6%), 0 1px 1px -1px rgb(0 0 0 / 10%), 0 1px 2px 0 rgb(0 0 0 / 5%)',
  },

  // Component slots: status dots.
  'status-dot-size': { kind: 'length', min: 4, max: 14, default: 6 },
  'status-dot-radius': { kind: 'length', min: 0, max: 9999, default: 9999 },
  'status-dot-halo': { kind: 'length', min: 0, max: 8, default: 3 },

  // Terminal cursor style.
  'terminal-cursor-style': {
    kind: 'enum',
    values: ['bar', 'block', 'underline'],
    default: 'bar',
  },
}

export function isThemeValueToken(name: string): boolean {
  return Object.hasOwn(THEME_VALUE_TOKENS, name)
}
