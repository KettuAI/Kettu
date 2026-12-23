// Which Bot states a declarative avatar rig draws, told from the still picture it settles in:
// widgets, small sizes and reduced motion show no loop, so motion alone draws no state.

import type {
  AvatarRig,
  AvatarRigFace,
  AvatarRigPart,
  AvatarRigPose,
  AvatarRigShape,
  AvatarRigState,
} from './avatar-rig'

type PoseField = keyof AvatarRigPose

const POSE_REST: Readonly<Record<PoseField, number>> = {
  tx: 0,
  ty: 0,
  rot: 0,
  sx: 1,
  sy: 1,
  op: 1,
  desat: 0,
}
// The renderer fades parts only and takes the color out of the whole body only.
const BODY_FIELDS: readonly PoseField[] = ['tx', 'ty', 'rot', 'sx', 'sy', 'desat']
const PART_FIELDS: readonly PoseField[] = ['tx', 'ty', 'rot', 'sx', 'sy', 'op']

function poseValue(pose: AvatarRigPose | undefined, field: PoseField): number {
  return pose?.[field] ?? POSE_REST[field]
}

/** Whether the rig gives `state` a pose of its own that looks different from the idle one. */
function posed(
  poses: Partial<Record<AvatarRigState, AvatarRigPose>> | undefined,
  state: AvatarRigState,
  fields: readonly PoseField[],
): boolean {
  const own = poses?.[state]
  if (!own) return false
  return fields.some((field) => poseValue(own, field) !== poseValue(poses.idle, field))
}

function shows(shape: AvatarRigShape): boolean {
  if (shape.k === 'wave') return true
  if (shape.k === 'pixels') {
    return shape.rows.some((row) => [...row].some((char) => shape.palette[char] !== undefined))
  }
  if (shape.op === 0) return false
  if (shape.k === 'sprite') return true
  const filled = shape.fill !== undefined && shape.fill !== 'none'
  const stroked = shape.stroke !== undefined && shape.stroke !== 'none' && shape.sw !== 0
  return filled || stroked
}

/** A wave's own paused color; its calmer hem alone is too little to tell the state by. */
function wavePauses(shape: AvatarRigShape): boolean {
  return shape.k === 'wave' && shape.pausedFill !== undefined && shape.pausedFill !== shape.fill
}

/** The cells a pixel face paints in a state, as the renderer lays its patches over each other. */
function pixelCells(
  face: Extract<AvatarRigFace, { kind: 'pixel-face' }>,
  state: AvatarRigState,
): Map<string, string> {
  const cells = new Map<string, string>()
  for (const [row, col, chars] of face.states[state] ?? []) {
    ;[...chars].forEach((char, index) => {
      const fill = face.palette[char]
      if (fill !== undefined) cells.set(`${row}:${col + index}`, fill)
    })
  }
  return cells
}

function faceDraws(face: AvatarRigFace, state: AvatarRigState): boolean {
  if (face.kind === 'pixel-face') {
    if (state === 'working' && face.visor) return true
    const cells = pixelCells(face, state)
    const idle = pixelCells(face, 'idle')
    if (cells.size === 0) return false
    return cells.size !== idle.size || [...cells].some(([at, fill]) => idle.get(at) !== fill)
  }
  // Clay eyes are the same while working as at rest; its goggles or mouth tell the two apart.
  if (face.kind === 'dual-arc' && face.style === 'clay' && state === 'working') {
    return face.goggles !== undefined || face.mouth !== undefined
  }
  return true
}

/** Whether the still picture `rig` settles in for `state` can be told from its idle one. */
export function avatarRigDraws(rig: AvatarRig, state: AvatarRigState): boolean {
  if (state === 'idle') return true
  const { face } = rig

  const holdsFace = (part: AvatarRigPart) => face !== undefined && face.parentPart === part.id
  const partShows = (part: AvatarRigPart): boolean =>
    holdsFace(part) || part.shapes.some(shows) || (part.parts ?? []).some(partShows)
  const partDraws = (part: AvatarRigPart): boolean => {
    const hidden = poseValue(part.pose?.[state], 'op') === 0
    if (hidden && poseValue(part.pose?.idle, 'op') === 0) return false
    if (posed(part.pose, state, PART_FIELDS) && partShows(part)) return true
    if (hidden) return false
    return (
      (holdsFace(part) && faceDraws(face!, state)) ||
      (state === 'paused' && part.shapes.some(wavePauses)) ||
      (part.parts ?? []).some(partDraws)
    )
  }

  const parts = rig.parts ?? []
  const freeFace = face !== undefined && face.parentPart === undefined
  const bodyShows = freeFace || rig.body.shapes.some(shows) || parts.some(partShows)
  return (
    (posed(rig.body.pose, state, BODY_FIELDS) && bodyShows) ||
    (freeFace && faceDraws(face, state)) ||
    parts.some(partDraws) ||
    (rig.accents?.[state] ?? []).some((accent) => accent.shapes.some(shows)) ||
    (state === 'paused' && [...(rig.backdrop ?? []), ...rig.body.shapes].some(wavePauses))
  )
}
