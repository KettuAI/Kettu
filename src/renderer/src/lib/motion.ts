import type { Transition } from 'motion/react'

/** Springs from the design system: stiffness / damping / mass. */
export const springs = {
  card: { type: 'spring', stiffness: 320, damping: 28, mass: 1 },
  panel: { type: 'spring', stiffness: 1200, damping: 80, mass: 0.1 },
} satisfies Record<string, Transition>

/** Motion exit for dismissed alerts and banners: opacity at --duration-fast. */
export const fadeExit = { opacity: 0, transition: { duration: 0.12 } }

/** What follows the pointer or the wheel: --duration-fast and --ease-out-quart. */
export const follow = {
  type: 'tween',
  duration: 0.12,
  ease: [0.165, 0.84, 0.44, 1],
} satisfies Transition

/** A camera move a button or key asks for: --duration-base and --ease-out-quart. */
export const glide = {
  type: 'tween',
  duration: 0.2,
  ease: [0.165, 0.84, 0.44, 1],
} satisfies Transition

/**
 * The artifact viewer's floating cards coming and going, and what makes room for them, which moves
 * with them: --avs-card-time and --ease-out-quint.
 */
export const viewerCard = {
  type: 'tween',
  duration: 0.28,
  ease: [0.22, 1, 0.36, 1],
} satisfies Transition

/** A floating card coming in: --duration-card-in and --ease-out-quint. */
export const cardIn = {
  type: 'tween',
  duration: 0.24,
  ease: [0.22, 1, 0.36, 1],
} satisfies Transition

/** A floating card going: --duration-card-out and --ease-out-quint. */
export const cardOut = {
  type: 'tween',
  duration: 0.18,
  ease: [0.22, 1, 0.36, 1],
} satisfies Transition

/** The artifact canvas's camera moving between frames and places: --ease-out-quint. */
export const cameraGlide = {
  type: 'tween',
  duration: 0.24,
  ease: [0.22, 1, 0.36, 1],
} satisfies Transition

/** The artifact canvas's camera moving in to a frame or back out from it. */
export const openGlide = {
  type: 'tween',
  duration: 0.32,
  ease: [0.22, 1, 0.36, 1],
} satisfies Transition
