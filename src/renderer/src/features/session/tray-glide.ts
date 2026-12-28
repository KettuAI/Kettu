import { rowGlide } from '@renderer/lib/row-glide'

/** The composer tray's rows; whole-computer control paints its row solid and keeps that. */
export const glideTrayRows = rowGlide('button.ks-row, .ks-row[data-item]', '[data-tone="computer"]')
