// Compact Unicode QR renderer for terminal commands (`kettu pair` and `kettu login`).

import { renderUnicodeCompact } from 'uqr'

/** Renders a QR code black on white regardless of terminal colors so a phone camera reads it. */
export function terminalQr(text: string): string {
  return renderUnicodeCompact(text, { ecc: 'L', border: 2 })
    .split('\n')
    .map((line) => `\x1b[30;107m${line}\x1b[0m`)
    .join('\n')
}
