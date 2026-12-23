// The fixed colors of an exported picture. On screen a diagram takes the theme's own; a file has
// no theme to follow, so it carries one of these two.

import type { DiagramColor } from './format'

export interface DiagramPalette {
  ground: string
  text: string
  muted: string
  /** A node without a color, and the lines between nodes. */
  fill: string
  line: string
  edge: string
  lane: string
  laneLine: string
  colors: Readonly<Record<DiagramColor, { fill: string; line: string }>>
}

export const LIGHT_PALETTE: DiagramPalette = {
  ground: '#ffffff',
  text: '#383838',
  muted: '#5c5c5c',
  fill: '#ffffff',
  line: '#b9bbc0',
  edge: '#85888f',
  lane: '#fafafa',
  laneLine: '#e0e1e4',
  colors: {
    gray: { fill: '#f1f2f4', line: '#a4a8b0' },
    blue: { fill: '#e8effb', line: '#7fa5e6' },
    green: { fill: '#e6f2eb', line: '#74b494' },
    amber: { fill: '#faf1dd', line: '#d3a94c' },
    red: { fill: '#f9e9e6', line: '#d98c80' },
    violet: { fill: '#f0ebfa', line: '#a78fdd' },
  },
}

export const DARK_PALETTE: DiagramPalette = {
  ground: '#141416',
  text: '#d0d0d0',
  muted: '#ababad',
  fill: '#212124',
  line: '#56575c',
  edge: '#85868c',
  lane: '#19191b',
  laneLine: '#343539',
  colors: {
    gray: { fill: '#2b2c30', line: '#6c6f77' },
    blue: { fill: '#1d2a40', line: '#4f78bd' },
    green: { fill: '#1b3126', line: '#458a67' },
    amber: { fill: '#352b17', line: '#957431' },
    red: { fill: '#3a2320', line: '#a85d52' },
    violet: { fill: '#2b2440', line: '#7a62b5' },
  },
}
