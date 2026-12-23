// Office files of a project opened as typed artifacts: which file becomes which type, and the link
// an artifact keeps to the file it was made from, which it can be saved back to.

import { projectFileProblem } from './artifact-project-file'
import type { ArtifactTypeName } from './artifact-types'

export const OFFICE_FORMATS = ['docx', 'pptx', 'xlsx', 'csv'] as const

export type OfficeFormat = (typeof OFFICE_FORMATS)[number]

/** The type each format opens as. */
export const OFFICE_TYPES = {
  docx: 'document',
  pptx: 'slides',
  xlsx: 'sheet',
  csv: 'sheet',
} as const satisfies Record<OfficeFormat, ArtifactTypeName>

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

/**
 * What of an Excel or CSV file opening it as a sheet can leave out that saving back would then
 * remove from the file. How something looks, such as theme colors or print settings, is not here.
 */
export const OFFICE_LOSSES = [
  'rows',
  'columns',
  'cells',
  'sheets',
  'texts',
  'formulas',
  'merges',
  'filters',
  'charts',
  'pictures',
  'shapes',
  'comments',
  'links',
  'validations',
  'conditions',
  'tables',
  'pivots',
  'names',
  'sparklines',
  'external',
  'objects',
  'macros',
  'hidden',
  'protection',
] as const

export type OfficeLossKind = (typeof OFFICE_LOSSES)[number]

export interface OfficeLoss {
  kind: OfficeLossKind
  count: number
}

/** The losses with something to them, in the order they are told. */
export function officeLosses(counts: Partial<Record<OfficeLossKind, number>>): OfficeLoss[] {
  return OFFICE_LOSSES.flatMap((kind) => {
    const count = counts[kind] ?? 0
    return count > 0 ? [{ kind, count }] : []
  })
}

/** Losses as they were stored; null for anything else. */
export function parseOfficeLosses(value: unknown): OfficeLoss[] | null {
  if (!Array.isArray(value)) return null
  const counts: Partial<Record<OfficeLossKind, number>> = {}
  for (const item of value as unknown[]) {
    const { kind, count } = (item ?? {}) as Partial<OfficeLoss>
    if (!OFFICE_LOSSES.includes(kind as OfficeLossKind)) return null
    if (!Number.isSafeInteger(count) || count! < 1) return null
    counts[kind!] = count!
  }
  return officeLosses(counts)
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
  /** Why syncing stopped on its own: the file changed outside Kettu. Cleared when it starts again. */
  stopped?: 'changed'
  /** What of the file was not read in, for which it is not saved back; absent when all of it was. */
  lost?: OfficeLoss[]
}

/**
 * What an Office file holds, counted by the conversion that opens it: what comes in, what becomes
 * a picture or a table, and what is left out.
 */
export type OfficeSummary =
  | {
      format: 'docx'
      headings: number
      tables: number
      pictures: number
      /** Pictures of kinds a document cannot show. */
      droppedPictures: number
      /** It has headers or footers. */
      headers: boolean
      comments: number
      /** It has tracked changes. */
      changes: boolean
    }
  | {
      format: 'pptx'
      slides: number
      pictures: number
      /** Slides with speaker notes. */
      notes: number
      /** Elements brought in as pictures. */
      asPictures: number
      /** Charts brought in as tables of their numbers. */
      asTables: number
      dropped: number
    }
  | {
      format: 'xlsx'
      sheets: number
      formulas: number
      merges: number
      charts: number
      droppedCharts: number
      droppedPictures: number
      /** What keeps it from being saved back; absent from older hosts. */
      lost?: OfficeLoss[]
      /** Sheets hidden in the file, which show once it is opened. */
      hiddenSheets?: number
    }
  | { format: 'csv'; rows: number; columns: number; lost?: OfficeLoss[] }
