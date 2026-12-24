import type { TFunction } from 'i18next'
import { versionInHand } from '@shared/artifacts'
import type { Writer } from './use-present-agents'

/** What the notice of an agent writing says: the slide, section or frame the agent holds, else the version. */
export function writingLead(
  t: TFunction<['artifacts', 'common']>,
  writer: Writer,
  head: number,
  frames: readonly { id: string; name: string }[] | null,
): string {
  const piece = writer.pieces?.find((p) => p.kind !== 'whole')
  if (piece?.kind === 'slide') {
    return t('viewer.writing.slide', { agent: writer.name, number: piece.number })
  }
  if (piece?.kind === 'frame') {
    const name = frames?.find((f) => f.id === piece.id)?.name
    if (name) return t('viewer.writing.piece', { agent: writer.name, name })
  }
  if (piece?.kind === 'section') {
    return t('viewer.writing.section', { agent: writer.name })
  }
  return t('viewer.writing.version', {
    agent: writer.name,
    version: versionInHand(head, writer.writing),
  })
}
