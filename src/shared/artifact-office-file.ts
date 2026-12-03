// Office files of a project opened as typed artifacts: which file becomes which type, and the link
// an artifact keeps to the file it was made from, which it can be saved back to.

import { projectFileProblem } from './artifact-project-file'
import type { ArtifactTypeName } from './artifact-types'

export const OFFICE_FORMATS = ['docx', 'pptx', 'xlsx', 'csv'] as const

export type OfficeFormat = (typeof OFFICE_FORMATS)[number]

/** The type each format opens as. */
export const OFFICE_TYPES: Readonly<Record<OfficeFormat, ArtifactTypeName>> = {
  docx: 'document',
  pptx: 'slides',
  xlsx: 'sheet',
  csv: 'sheet',
}

/** The format a file is by its extension; null for one that opens as no type. */
export function officeFormatOf(path: string): OfficeFormat | null {
  const match = /\.([A-Za-z]+)$/.exec(path)
  const extension = match?.[1]?.toLowerCase()
  return (OFFICE_FORMATS as readonly string[]).includes(extension ?? '')
    ? (extension as OfficeFormat)
    : null
}

/** Whether `value` names an Office file by a relative path that stays in its project. */
export function officeFileProblem(value: string): string | null {
  return projectFileProblem(value, OFFICE_FORMATS)
}

/** The file of its project an artifact was made from. */
export interface ArtifactOfficeFile {
  /** Relative to the artifact's project, `/`-separated. */
  path: string
  format: OfficeFormat
  /** Every new version is written to the file. */
  sync: boolean
  /** Saving back asks before it replaces the file. */
  ask: boolean
}
