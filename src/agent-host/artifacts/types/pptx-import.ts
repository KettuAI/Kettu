// A PowerPoint file read by pptxtojson and mapped to a deck. Loaded with the first import.

import { parse } from 'pptxtojson/dist/index.js'
import { mapPresentation, pptxChartLabels, type PptxImport } from '@shared/pptx-deck'

/** The deck a PowerPoint file makes. Throws when the file cannot be read as one. */
export async function pptxDeck(bytes: Uint8Array): Promise<PptxImport> {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  const [found, labels] = await Promise.all([
    parse(buffer as ArrayBuffer, { imageMode: 'base64', videoMode: 'none', audioMode: 'none' }),
    pptxChartLabels(bytes),
  ])
  return mapPresentation(found, labels)
}
