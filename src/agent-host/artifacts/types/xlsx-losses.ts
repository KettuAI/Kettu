// What an .xlsx file holds that a workbook has no place for, counted from the file's own parts, so
// a file that would come back without it is not written over. Only what is content counts: theme
// colors, print settings and the like change how the file looks or prints.

import JSZip from 'jszip'
import { SHEET_LIMITS } from '@shared/artifact-sheet'
import { parseXml, readText } from '@shared/office-xml'
import type { OfficeLossKind } from '@shared/artifact-office-file'
import { parseAutoFilter, type FilterLimits } from '@shared/xlsx-read'
import { sheetMetadata } from './xlsx-cells'

type Counts = Partial<Record<OfficeLossKind, number>>

const count = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0

/** An element's opening tag, whatever prefix the file gives its namespace. */
const tag = (name: string): RegExp => new RegExp(`<(?:\\w+:)?${name}[\\s/>]`, 'g')

const FORMULA = /<(?:\w+:)?f\s[^>]*\bt="(?:array|dataTable)"/g
const CF_RULE = tag('cfRule')
const PLOT =
  /<(?:\w+:)?(?:bar|bar3D|line|line3D|area|area3D|pie|pie3D|doughnut|ofPie|scatter|bubble|radar|stock|surface|surface3D)Chart[\s>]/g
const DEFINED_NAME = /<(?:\w+:)?definedName\s([^>]*)>([^<]*)</g

/** Names people gave ranges; Excel's own, hidden ones and ones that lead nowhere are not counted. */
function definedNames(workbook: string): number {
  return [...workbook.matchAll(DEFINED_NAME)].filter(
    ([, attrs, refers]) =>
      !/\bname="_xlnm\./i.test(attrs!) &&
      !/\bhidden="(?:1|true)"/.test(attrs!) &&
      refers!.trim() !== '' &&
      !refers!.includes('#REF!'),
  ).length
}

/** Filter criteria a sheet's filter cannot say, such as colors, dates by month, top tens, or over-limit lists. */
function filterRules(sheet: string, limits: FilterLimits): number {
  const filter = /<((?:\w+:)?)autoFilter\s[^>]*[^/]>[\s\S]*?<\/\1autoFilter>/.exec(sheet)?.[0]
  if (!filter) return 0
  const node = parseXml(filter)
  return node ? parseAutoFilter(node, limits).lostColumns : 0
}

/** `charts` is how many of the file's charts the workbook took. */
export async function xlsxLosses(
  bytes: Uint8Array,
  kept: { charts: number; filterValues: number; filterValue?: number },
): Promise<Counts> {
  const filterLimits: FilterLimits = {
    filterValues: kept.filterValues,
    filterValue: kept.filterValue ?? SHEET_LIMITS.filterValue,
  }
  const zip = await JSZip.loadAsync(bytes)
  const lost: Counts = {}
  const add = (kind: OfficeLossKind, n: number): void => {
    lost[kind] = (lost[kind] ?? 0) + n
  }
  let charts = 0
  let mixed = 0
  let threads = 0
  add('names', definedNames((await readText(zip, 'xl/workbook.xml')) ?? ''))
  for (const entry of Object.values(zip.files)) {
    if (entry.dir || !entry.name.startsWith('xl/')) continue
    const [folder, file = ''] = entry.name.slice(3).split(/\/(?=[^/]*$)/)
    if (entry.name === 'xl/vbaProject.bin' || folder === 'macrosheets') add('macros', 1)
    else if (folder === 'embeddings' || folder === 'ctrlProps') add('objects', 1)
    else if (folder === 'slicers' || folder === 'timelines') add('objects', 1)
    else if (folder === 'activeX' && file.endsWith('.xml')) add('objects', 1)
    else if (folder === 'model') add('external', 1)
    if (!file.endsWith('.xml') && !folder!.endsWith('.xml')) continue
    if (folder === 'worksheets') {
      const xml = await entry.async('string')
      add('formulas', count(xml, FORMULA))
      // Everything else a sheet has follows its cells, which can be most of the file.
      const { rest } = sheetMetadata(xml)
      add('links', count(rest, tag('hyperlink')))
      add('validations', count(rest, tag('dataValidation')))
      add('sparklines', count(rest, tag('sparklineGroup')))
      add('filters', filterRules(rest, filterLimits))
      // Excel writes some rules twice, the second time with what older versions do not know.
      const again = count(rest, /<x14:cfRule[\s/>]/g)
      add('conditions', count(rest, CF_RULE) - again || again)
    } else if (folder === 'drawings') {
      const xml = (await entry.async('string')).replace(
        /<mc:Fallback[\s>][\s\S]*?<\/mc:Fallback>/g,
        '',
      )
      // Shapes drawn inside a chart belong to it.
      if (tag('userShapes').test(xml)) continue
      charts += count(xml, /<(?:c|cx\d*):chart[\s/>]/g)
      add('pictures', count(xml, tag('pic')))
      add('shapes', count(xml, /<(?:\w+:)?(?:sp|cxnSp|relIds)[\s>]/g))
    } else if (folder === 'charts' && /^chart\d*\.xml$/.test(file)) {
      if (count(await entry.async('string'), PLOT) > 1) mixed++
    } else if (folder === 'threadedComments') {
      threads += count(await entry.async('string'), tag('threadedComment'))
    } else if (folder === 'comments' || /comments\d*\.xml$/i.test(entry.name)) {
      add('comments', count(await entry.async('string'), tag('comment')))
    } else if (folder === 'tables') add('tables', 1)
    else if (folder === 'pivotTables') add('pivots', 1)
    else if (folder === 'externalLinks') add('external', 1)
    else if (entry.name === 'xl/connections.xml') {
      add('external', count(await entry.async('string'), tag('connection')))
    } else if (entry.name === 'xl/cellimages.xml') {
      add('pictures', count(await entry.async('string'), tag('cellImage')))
    } else if (entry.name === 'xl/richData/richValueRel.xml') {
      add('pictures', count(await entry.async('string'), tag('rel')))
    } else if (entry.name === 'xl/richData/rdrichvaluestructure.xml') {
      add('objects', count(await entry.async('string'), /\bt="_linkedentity/g))
    }
  }
  // A chart of two kinds is read as its first one alone.
  lost.charts = Math.max(charts - kept.charts, mixed, 0)
  if (!lost.comments) lost.comments = threads
  return lost
}
