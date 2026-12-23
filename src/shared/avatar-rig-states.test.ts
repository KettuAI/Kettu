import { describe, expect, it } from 'vitest'
import { missingAvatarStates } from './avatar-packs'
import { avatarRigDraws } from './avatar-rig-states'
import { AVATAR_RIG_STATES, validateAvatarRig, type AvatarRig } from './avatar-rig'

const DOT = { k: 'circle', cx: 64, cy: 64, r: 40, fill: 'paper:m' } as const
const CLAY = { kind: 'dual-arc', style: 'clay', lx: 50, rx: 78, cy: 60, r: 5 } as const

/** A rig as a pack holds it: one the format takes. */
function rigOf(extra: Partial<Omit<AvatarRig, 'body'>> & { body?: Partial<AvatarRig['body']> }) {
  const raw = { v: 1, box: [0, 0, 128, 128], ...extra }
  const checked = validateAvatarRig({ ...raw, body: { o: [64, 64], shapes: [DOT], ...extra.body } })
  if (!checked.ok) throw new Error(checked.message)
  return checked.rig
}

const drawn = (rig: AvatarRig) => AVATAR_RIG_STATES.filter((state) => avatarRigDraws(rig, state))

describe('avatarRigDraws', () => {
  it('counts a pose only when it is the state’s own and looks different from idle', () => {
    expect(drawn(rigOf({}))).toEqual(['idle'])
    expect(
      drawn(
        rigOf({
          body: {
            pose: { idle: { ty: 2 }, working: { ty: 2 }, needs: { ty: -4 }, done: {}, paused: {} },
          },
        }),
      ),
    ).toEqual(['idle', 'needs', 'paused', 'done'])
    expect(drawn(rigOf({ body: { pose: { idle: { ty: 2 } } } }))).toEqual(['idle'])
    // The renderer does not fade the body.
    expect(drawn(rigOf({ body: { pose: { paused: { op: 0.4 } } } }))).toEqual(['idle'])
  })

  it('does not count a loop, which a still picture cannot show', () => {
    expect(drawn(rigOf({ body: { loop: { working: { bobY: 6 } } } }))).toEqual(['idle'])
  })

  it('counts parts that show, however deep, and none that stay hidden or are empty', () => {
    const child = { id: 'hand', o: [0, 0] as [number, number], shapes: [DOT] }
    const pose = { working: { rot: 20 } }
    const inPart = (part: object) =>
      drawn(rigOf({ parts: [{ id: 'arm', o: [0, 0], shapes: [], ...part }] }))
    expect(inPart({ parts: [{ ...child, pose }] })).toEqual(['idle', 'working'])
    expect(inPart({ pose, parts: [child] })).toEqual(['idle', 'working'])
    expect(inPart({ pose })).toEqual(['idle'])
    expect(
      inPart({ pose: { idle: { op: 0 }, working: { op: 0 } }, parts: [{ ...child, pose }] }),
    ).toEqual(['idle'])
    expect(
      inPart({ shapes: [DOT], pose: { idle: { op: 0 }, done: { op: 1 }, needs: { op: 0 } } }),
    ).toEqual(['idle', 'done'])
  })

  it('counts accents with something in them', () => {
    const accent = { o: [0, 0] as [number, number], anim: 'bob' as const }
    expect(
      drawn(
        rigOf({
          accents: {
            working: [{ ...accent, shapes: [DOT] }],
            needs: [],
            paused: [{ ...accent, shapes: [] }],
            done: [{ ...accent, shapes: [{ ...DOT, op: 0 }] }],
          },
        }),
      ),
    ).toEqual(['idle', 'working'])
  })

  it('knows what each kind of face changes', () => {
    const all = [...AVATAR_RIG_STATES]
    const pill = { kind: 'pill-morph', ex: 64, ey: 60, sp: 24, idleTilt: [0, 0] } as const
    expect(drawn(rigOf({ face: { ...pill, idleTilt: [0, 0] } }))).toEqual(all)
    expect(drawn(rigOf({ face: { ...CLAY, style: 'origami' } }))).toEqual(all)
    expect(drawn(rigOf({ face: CLAY }))).toEqual(['idle', 'needs', 'paused', 'done'])
    expect(drawn(rigOf({ face: { ...CLAY, mouth: { cx: 64, cy: 80 } } }))).toEqual(all)

    const pixels = {
      kind: 'pixel-face',
      palette: { a: '#112233', b: '#445566' },
      states: {
        idle: [[2, 2, 'aa']],
        working: [[2, 2, 'ab']],
        needs: [
          [2, 2, 'a'],
          [2, 3, 'a'],
        ],
        done: [[2, 2, '..']],
      },
    } as AvatarRig['face'] & { kind: 'pixel-face' }
    expect(drawn(rigOf({ face: pixels }))).toEqual(['idle', 'working'])
    const visor = { x: 0, y: 0, w: 64, h: 8, fill: '#112233' }
    expect(drawn(rigOf({ face: { ...pixels, states: {}, visor } }))).toEqual(['idle', 'working'])
  })

  it('counts a wave as paused only by its own paused color', () => {
    const wave = { k: 'wave', kind: 'ghost', cx: 64, cy: 64, scale: 40, fill: '#112233' } as const
    expect(drawn(rigOf({ body: { shapes: [wave] } }))).toEqual(['idle'])
    expect(drawn(rigOf({ body: { shapes: [{ ...wave, pausedFill: '#445566' }] } }))).toEqual([
      'idle',
      'paused',
    ])
  })
})

describe('missingAvatarStates', () => {
  it('takes images and the rig together', () => {
    const rig = rigOf({ body: { pose: { needs: { ty: -4 } } } })
    const states = { idle: 'assets/a.svg', done: 'assets/b.svg' }
    expect(missingAvatarStates({ states })).toEqual(['working', 'needs', 'paused'])
    expect(missingAvatarStates({ states, rig })).toEqual(['working', 'paused'])
  })
})
