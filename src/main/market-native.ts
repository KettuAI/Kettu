// The programs of its own a plugin's listing names, and the public build each came from. The host
// downloads by the package's manifest and never by this, which only tells the user about them.

import {
  PROGRAM_ARCHS,
  PROGRAM_BYTES,
  PROGRAM_PLATFORMS,
  PROGRAM_RUN_CHARS,
  type BuiltProgram,
  type ListedNative,
  type ProgramArch,
  type ProgramBuild,
  type ProgramPlatform,
} from '@shared/plugin-native'

type Fields = Record<string, unknown>

const SOURCE = /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/
const SHA256 = /^[0-9a-f]{64}$/
const COMMIT = /^[0-9a-f]{40,64}$/
const MAX_TEXT = 1_000
const MAX_PROGRAMS = PROGRAM_PLATFORMS.length * PROGRAM_ARCHS.length

function fieldsOf(value: unknown): Fields | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : null
}

/** One line as it is shown: nothing in it breaks the line or turns its reading direction. */
function line(value: unknown, max = MAX_TEXT): string | null {
  return typeof value === 'string' &&
    value !== '' &&
    value.length <= max &&
    !/[\p{Cc}\p{Cf}]/u.test(value)
    ? value
    : null
}

function buildOf(value: unknown, source: string): ProgramBuild | null {
  const fields = fieldsOf(value)
  const workflow = fieldsOf(fields?.workflow)
  const commit = line(fields?.commit)
  const run = line(fields?.run)
  const path = line(workflow?.path)
  const ref = line(workflow?.ref)
  const trigger = line(fields?.trigger)
  const signer = line(fields?.signer)
  if (!fields || !path || !ref || !trigger || !commit || !COMMIT.test(commit)) return null
  // The page a click opens is a build of the very repository, whatever the answer says. GitHub
  // writes its name there in its own letter case.
  const runs = `${source}/actions/runs/`.toLowerCase()
  if (!run?.toLowerCase().startsWith(runs) || URL.parse(run)?.href !== run) return null
  return {
    commit,
    run,
    workflow: { path, ref },
    ...(signer ? { signer } : {}),
    trigger,
    // Anything but a clear yes is said to be the author's own machine.
    hosted: fields.hosted === true,
  }
}

function programOf(value: unknown, source: string): BuiltProgram | null {
  const fields = fieldsOf(value)
  const build = buildOf(fields?.build, source)
  const url = line(fields?.url)
  const { platform, arch, sha256, size } = fields ?? {}
  if (
    !build ||
    !(PROGRAM_PLATFORMS as readonly unknown[]).includes(platform) ||
    !(PROGRAM_ARCHS as readonly unknown[]).includes(arch) ||
    !url?.startsWith(`${source}/releases/download/`) ||
    typeof sha256 !== 'string' ||
    !SHA256.test(sha256) ||
    typeof size !== 'number' ||
    !Number.isInteger(size) ||
    size < 1 ||
    size > PROGRAM_BYTES
  ) {
    return null
  }
  return {
    platform: platform as ProgramPlatform,
    arch: arch as ProgramArch,
    url,
    sha256,
    size,
    run: line(fields?.run, PROGRAM_RUN_CHARS),
    build,
  }
}

/** A listing's `native`; left out when any of it cannot be read, since half of it would mislead. */
export function parseListedNative(value: unknown): { native?: ListedNative } {
  const fields = fieldsOf(value)
  const source = line(fields?.source)
  if (!fields || !source || !SOURCE.test(source) || !Array.isArray(fields.programs)) return {}
  const programs = fields.programs
    .slice(0, MAX_PROGRAMS)
    .map((program: unknown) => programOf(program, source))
  if (programs.length === 0 || programs.includes(null)) return {}
  return {
    native: {
      source,
      start: fields.start === 'auto' ? 'auto' : 'demand',
      headless: fields.headless === true,
      programs: programs as BuiltProgram[],
    },
  }
}
