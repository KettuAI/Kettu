// Host-side save of a user's diagram edits (`artifacts.writeDiagram`): checks node-level agent
// locks, three-way merges concurrent edits at the page/node/edge level when an agent version
// landed since `baseVersion`, places only unplaced nodes, and skips writing no-op versions.

import { INLINE_FILE_BYTES, VERSION_BYTES } from '@shared/artifact-files'
import { changedNodes } from '@shared/diagram/changes'
import { DIAGRAM_FILE, diagramText, parseDiagram, type Diagram } from '@shared/diagram/format'
import { mergeDiagrams } from '@shared/diagram/merge'
import { placeDiagram } from '@shared/diagram/update'
import { HostError } from '../errors'
import { t } from '../i18n'
import { ArtifactError, type ArtifactStore, type FoundVersion } from './store'
import { ContentError, type ArtifactTypes } from './types/registry'

const MAX_CONFLICT_RETRIES = 3

function isRetryableConflict(error: unknown): boolean {
  if (!(error instanceof ArtifactError) || error.reason !== 'conflict') return false
  const held = error.state?.held
  return !Array.isArray(held) || held.length === 0
}

function parseOrThrow(text: string): Diagram {
  const parsed = parseDiagram(text)
  if ('problems' in parsed) {
    throw new HostError('invalid_params', parsed.problems.join(' '))
  }
  return parsed.diagram
}

async function readVersionDiagram(
  store: ArtifactStore,
  found: FoundVersion,
): Promise<{ text: string; diagram: Diagram }> {
  const file = found.files.find((f) => f.path === DIAGRAM_FILE)
  const text = file ? (await store.bytes(found, file)).toString('utf8') : ''
  return { text, diagram: parseOrThrow(text) }
}

/**
 * Persists a user's edited `diagram.json` as a new version. When another version (such as an
 * agent's write) landed after `baseVersion`, merges the user's changes from `baseVersion` onto the
 * current head at page/node/edge granularity so neither side is lost, while still refusing any
 * user edit that touches a node currently held or being written by an agent's running turn.
 */
export async function writeDiagram(
  store: ArtifactStore,
  types: ArtifactTypes,
  input: {
    id: string
    baseVersion: number
    text: string
    client?: string
  },
): Promise<{ version: number; merged: boolean; text: string }> {
  const incomingBytes = Buffer.from(input.text, 'utf8')
  if (incomingBytes.length > INLINE_FILE_BYTES) {
    throw new HostError('invalid_params', `${DIAGRAM_FILE} may be at most 5 MiB`, {
      reason: 'too_large',
    })
  }
  const incoming = parseOrThrow(input.text)

  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt++) {
    const head = await store.get(input.id)
    if (head.type?.name !== 'diagram') {
      throw new HostError('invalid_params', `${input.id} is not a diagram`)
    }
    store.refuseDeleted(head)
    if (
      !Number.isSafeInteger(input.baseVersion) ||
      input.baseVersion < 1 ||
      input.baseVersion > head.artifact.head
    ) {
      throw new ArtifactError(
        'conflict',
        t('artifacts.noVersion', { id: head.artifact.id, version: input.baseVersion }),
        { version: head.artifact.head, deleted: false, changed: [] },
        `${head.artifact.id} is at version ${head.artifact.head}, not version ${input.baseVersion}`,
      )
    }
    const { text: headText, diagram: headDiagram } = await readVersionDiagram(store, head)

    let merged = false
    let ancestorDiagram = headDiagram
    if (input.baseVersion < head.artifact.head) {
      const ancestor = await store.get(input.id, { version: input.baseVersion })
      ancestorDiagram = (await readVersionDiagram(store, ancestor)).diagram
      merged = true
    }

    const diff = changedNodes(ancestorDiagram, incoming)
    const touchesNode = (page: string, nodeId: string): boolean =>
      diff.some((item) => item.page === page && item.id === nodeId)

    if (store.held(input.id).length > 0) {
      store.refuseHeld(
        input.id,
        head.artifact.head,
        (piece) => piece.kind === 'node' && touchesNode(piece.page, piece.id),
      )
    }
    store.refuseWritingNodes(input.id, head.artifact.head, touchesNode)

    const combined = merged
      ? mergeDiagrams(ancestorDiagram, headDiagram, incoming, 'incoming')
      : incoming
    const placed = placeDiagram(combined, headDiagram)
    const nextText = diagramText(placed)
    const bytes = Buffer.from(nextText, 'utf8')
    if (bytes.length > INLINE_FILE_BYTES || bytes.length > VERSION_BYTES) {
      throw new HostError('invalid_params', `${DIAGRAM_FILE} is too large`, {
        reason: 'too_large',
      })
    }
    try {
      types.check(head.type, {
        paths: new Set([DIAGRAM_FILE]),
        entry: nextText,
        changed: new Map<string, Uint8Array>([[DIAGRAM_FILE, bytes]]),
      })
    } catch (error) {
      if (error instanceof ContentError) {
        throw new HostError('invalid_params', error.problems.join(' '))
      }
      throw error
    }

    if (nextText === headText) {
      if (input.client !== undefined) store.edits.landed(input.id, input.client)
      return { version: head.artifact.head, merged, text: headText }
    }

    try {
      const { version } = await store.write({
        id: input.id,
        baseVersion: head.artifact.head,
        changes: [{ path: DIAGRAM_FILE, data: bytes }],
        pages: 1,
        author: null,
        note: null,
        type: head.type,
        client: input.client,
      })
      return { version, merged, text: nextText }
    } catch (error) {
      if (isRetryableConflict(error) && attempt < MAX_CONFLICT_RETRIES) continue
      throw error
    }
  }
  throw new HostError('conflict', 'The diagram changed concurrently; please retry')
}
