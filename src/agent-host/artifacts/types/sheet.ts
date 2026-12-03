// The sheet type: a workbook in JSON, its sheets' cells with values, formulas and styles, shown as
// a grid that calculates, and exported to Excel, CSV and PDF.

import { BORDER_STYLES, parseWorkbook, SHEET_LIMITS } from '@shared/artifact-sheet'
import type { ContentDraft, TypePackage } from './registry'

function checkSheet(draft: ContentDraft): string[] {
  const parsed = parseWorkbook(draft.entry ?? '')
  return 'problems' in parsed ? parsed.problems : []
}

const GUIDANCE =
  'A sheet is a workbook in workbook.json: numbers and lists such as a budget, a comparison or a ' +
  'roster. Kettu shows it as a grid that calculates its formulas, lets the user edit cells, ' +
  'formats, merges and sheets, comment on cells and export it to Excel (.xlsx), CSV and PDF. To ' +
  'make one: write workbook.json as {"sheets": [{"name": "Q4", "cells": {...}}]} (read the ' +
  'workbook reference first), then call create_artifact_from_type with type sheet. You may give ' +
  'a .csv or .xlsx file instead of workbook.json, and Kettu converts it. To change it, ' +
  'read_artifact and update_artifact as for any artifact: edits on workbook.json for a few ' +
  'cells, or the whole file in files. Hard rules: a sheet holds only workbook.json; put numbers ' +
  'in cells as numbers, not text, and give them a format for currency or percent; use formulas ' +
  'for totals so they stay right when the user edits; every write is checked, and a refusal ' +
  'names the field to fix. The references workbook, cells and styles give the detail.'

const WORKBOOK =
  'workbook.json holds {"title": "Q4 budget", "styles": {...}, "sheets": [...]}. title is ' +
  'optional. styles names styles that cells and formats use by name (letters, digits, - and _). ' +
  `sheets lists 1 to ${SHEET_LIMITS.sheets} sheets; each is {"name", "cells", "columns", "rows", ` +
  '"merges", "freeze", "formats"}, only name and cells required. name is 1 to ' +
  `${SHEET_LIMITS.name} characters without [ ] : * ? / \\ and unique in the workbook. cells holds ` +
  'each filled cell by its A1 address in capitals, such as "B4". columns gives widths in pixels ' +
  'by column letters, {"A": 140, "B": 96} (92 when left out); rows gives heights in pixels by ' +
  'row number, {"1": 34} (30 when left out). merges lists ranges merged into one cell, ' +
  '["A1:D1"], which must not overlap; the top left cell holds the value. freeze is {"rows": 1, ' +
  '"columns": 1}, the rows at the top and columns at the left that stay in view. formats lists ' +
  '{"range": "B2:E9", "style": "money"} laid under the cells\' own styles, the way to format ' +
  `whole columns or blocks. Limits: ${SHEET_LIMITS.rows} rows and ${SHEET_LIMITS.columns} ` +
  `columns a sheet, ${SHEET_LIMITS.cells} filled cells a workbook. Example: {"styles": {"head": ` +
  '{"bold": true, "fill": "#f1f3f5", "border": {"bottom": {"style": "medium"}}}, "money": ' +
  '{"format": "$#,##0", "align": "right"}}, "sheets": [{"name": "Q4", "cells": {"A1": {"v": ' +
  '"Team", "s": "head"}, "B1": {"v": "Oct", "s": "head"}, "A2": "Desktop", "B2": 18400, "A3": ' +
  '"Total", "B3": "=SUM(B2:B2)"}, "columns": {"A": 132}, "freeze": {"rows": 1}, "formats": ' +
  '[{"range": "B2:B3", "style": "money"}]}]}.'

const CELLS =
  'A cell is a value alone, text, a number, true or false, or an object {"v", "f", "s"}. Text ' +
  'that starts with = is a formula: "=SUM(B2:D2)", "=B2/C2", "=AVERAGE(Q4!B2:B9)" (another ' +
  "sheet as Name!A1, quoted as 'Q4 plan'!A1 when the name has spaces). In the object form, v is " +
  'the value, f the formula with its = (v is then its last value, which Kettu fills in), and s ' +
  'the style, a name from styles or a style object. Write text that starts with = but is no ' +
  'formula as {"v": "=..."}. Dates are numbers as Excel counts them (days since 1899-12-30) ' +
  'with a format such as "yyyy-mm-dd". The usual Excel functions work: SUM, AVERAGE, MIN, MAX, ' +
  'COUNT, COUNTIF, SUMIF, IF, IFERROR, ROUND, VLOOKUP, XLOOKUP, INDEX, MATCH, TEXT, CONCAT, ' +
  `TODAY and more. Text is at most ${SHEET_LIMITS.text} characters, a formula ` +
  `${SHEET_LIMITS.formula}.`

const STYLES =
  'A style is {"bold", "italic", "underline", "strike", "color", "fill", "size", "font", ' +
  '"align", "valign", "wrap", "format", "border"}, every field optional. bold, italic, ' +
  'underline, strike and wrap are true or false; color is the text color and fill the ' +
  'background, both "#rrggbb"; size is the font size in points (11 when left out); font a font ' +
  'name; align is left, center or right (numbers align right on their own); valign top, middle ' +
  'or bottom; format an Excel number format such as "#,##0", "$#,##0.00", "0.0%" or ' +
  '"yyyy-mm-dd"; border is {"top", "right", "bottom", "left"}, each {"style", "color"} with ' +
  `style one of ${BORDER_STYLES.join(', ')}. Keep it plain: a bold header row on a light fill, ` +
  'numbers formatted, a total row with a line above it.'

export const sheetType: TypePackage = {
  name: 'sheet',
  title: 'Sheet',
  summary:
    'A spreadsheet of numbers or lists: sheets of cells with formulas and formats in JSON, ' +
    'exported to Excel, CSV and PDF.',
  formats: { 1: { check: checkSheet } },
  guidance: GUIDANCE,
  references: {
    workbook: { title: 'The workbook', text: WORKBOOK },
    cells: { title: 'Cells and formulas', text: CELLS },
    styles: { title: 'Styles', text: STYLES },
  },
  capabilities: ['content'],
  exports: ['xlsx', 'csv', 'pdf'],
}
