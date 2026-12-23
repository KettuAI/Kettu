// Where a device last left an artifact, which the host keeps for each of the owner's devices so a
// viewer opened from a list comes back there, after a restart too.

import { ARTIFACT_ENTRY, isWebPageFile } from './artifact-files'
import { parseArtifactLink, artifactLink, type ArtifactPlace } from './artifact-links'

/** A canvas page's camera: where its origin lies on screen, in pixels at zoom `z`. */
export interface PositionCamera {
  x: number
  y: number
  z: number
  /** It was fitted to the page, so it fits again in another size. */
  fitted: boolean
  /** The view's width it was left in, so another width shows the same middle. */
  width?: number
}

export interface ArtifactPosition {
  /** A canvas page or the frame open on it, a document's section, a slide or a web page's file. */
  place: ArtifactPlace
  /** The camera on a canvas page, which a frame open at reading size has none of. */
  camera: PositionCamera | null
}

// Far beyond any camera the canvas allows, so a stored one can never be absurd.
const MAX_OFFSET = 10_000_000
const MIN_ZOOM = 0.001
const MAX_ZOOM = 100
// Any real id will do: a place is checked by writing its link and reading it back.
const CHECK_ID = 'art_00000000000000000000000000'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isOffset(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_OFFSET
}

/** A place as a link names it, checked by its link's own rules; null for anything else. */
export function parsePlace(value: unknown): ArtifactPlace | null {
  if (!isRecord(value) || typeof value.kind !== 'string') return null
  try {
    return parseArtifactLink(artifactLink(CHECK_ID, value as ArtifactPlace))?.place ?? null
  } catch {
    return null
  }
}

function parseCamera(value: unknown): PositionCamera | null | undefined {
  if (value === null || value === undefined) return null
  if (!isRecord(value)) return undefined
  const { x, y, z, fitted, width } = value
  if (!isOffset(x) || !isOffset(y) || typeof fitted !== 'boolean') return undefined
  if (typeof z !== 'number' || !(z >= MIN_ZOOM && z <= MAX_ZOOM)) return undefined
  const wide = isOffset(width) && width > 0
  return { x, y, z, fitted, ...(wide ? { width } : {}) }
}

/** A position as a client sent it or the host's file holds it, checked; null for anything else. */
export function parseArtifactPosition(value: unknown): ArtifactPosition | null {
  if (!isRecord(value)) return null
  const place = parsePlace(value.place)
  const camera = parseCamera(value.camera)
  if (!place || camera === undefined) return null
  // Only a canvas page has a camera of its own.
  return { place, camera: place.kind === 'page' ? camera : null }
}

/**
 * Recovers a web page position whose file is not a valid HTML page back to `index.html`, leaving
 * valid HTML files and all other artifact places untouched.
 */
export function sanitizeArtifactPosition(position: ArtifactPosition): ArtifactPosition {
  if (position.place.kind === 'file' && !isWebPageFile(position.place.path)) {
    return { place: { kind: 'file', path: ARTIFACT_ENTRY }, camera: null }
  }
  return position
}
