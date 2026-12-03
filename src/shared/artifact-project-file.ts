// A document saved into its project: the path it may be saved at, relative to the project.

import { safeName } from './file-name'

const PATH_CHARS = 1024

/**
 * Whether `value` names a Markdown file, or with `extensions` a file of one of those, by a relative
 * path that stays where it starts.
 */
export function projectFileProblem(
  value: string,
  extensions: readonly string[] = ['md'],
): string | null {
  if (value.length === 0 || value.length > PATH_CHARS)
    return 'must be a path of 1 to 1024 characters'
  if (value.includes('\0')) return 'must not hold a NUL character'
  if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value)) {
    return 'must be relative to the project'
  }
  const segments = value.split(/[\\/]/).filter((s) => s !== '' && s !== '.')
  if (segments.length === 0) return 'must name a file'
  if (segments.includes('..')) return 'must not leave the project'
  if (segments.includes('.git')) return 'must not be inside .git'
  const name = segments[segments.length - 1]!
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || !extensions.includes(name.slice(dot + 1).toLowerCase())) {
    return `must name a ${extensions.map((e) => `.${e}`).join(' or ')} file`
  }
  return null
}

/** The path as `/`-separated segments without `.` or empty ones. */
export function normalizeProjectFile(value: string): string {
  return value
    .split(/[\\/]/)
    .filter((s) => s !== '' && s !== '.')
    .join('/')
}

/** A document's file named after its title, in `folder` of the project ('' for its top). */
export function documentFileName(title: string, folder = ''): string {
  const name = `${safeName(title, 'document')}.md`
  return folder === '' ? name : `${folder}/${name}`
}
