// The sheet type: a workbook in JSON, its sheets' cells with values, formulas and styles, shown as
// a grid that calculates, and exported to Excel, CSV and PDF.

import {
  BORDER_STYLES,
  CHART_HEIGHT,
  CHART_TYPES,
  CHART_WIDTH,
  FILTER_OPERATORS,
  parseWorkbook,
  SHEET_LIMITS,
} from '@shared/artifact-sheet'
import type { ContentDraft, TypePackage } from './registry'

function checkSheet(draft: ContentDraft): string[] {
  const parsed = parseWorkbook(draft.entry ?? '')
  return 'problems' in parsed ? parsed.problems : []
}

const GUIDANCE =
  'A sheet is a workbook in workbook.json: numbers and lists such as a budget, a comparison or a ' +
  'roster. Kettu shows it as a grid that calculates its formulas, with charts over it, lets the ' +
  'user edit cells, formats, merges, filters and sheets, comment on cells and export it to Excel ' +
  '(.xlsx), CSV and PDF. To ' +
  'make one: write workbook.json as {"sheets": [{"name": "Q4", "cells": {...}}]} (read the ' +
  'workbook reference first), then call create_artifact_from_type with type sheet. You may give ' +
  'a .csv or .xlsx file instead of workbook.json, and Kettu converts it. To change it, ' +
  'read_artifact and update_artifact as for any artifact: edits on workbook.json for a few ' +
  'cells, or the whole file in files. Hard rules: a sheet holds only workbook.json; put numbers ' +
  'in cells as numbers, not text, and give them a format for currency or percent; use formulas ' +
  'for totals so they stay right when the user edits; every write is checked, and a refusal ' +
  'names the field to fix. The references workbook, cells, styles, charts and filters give the ' +
  'detail.'

const WORKBOOK =
  'workbook.json holds {"title": "Q4 budget", "styles": {...}, "sheets": [...]}. title is ' +
  'optional. styles names styles that cells and formats use by name (letters, digits, - and _). ' +
  `sheets lists 1 to ${SHEET_LIMITS.sheets} sheets; each is {"name", "cells", "columns", "rows", ` +
  '"merges", "freeze", "formats", "filter", "charts", "hidden", "hiddenRows", "hiddenColumns", ' +
  '"protection"}, only name and cells required (filter and ' +
  'charts have references of their own). name is 1 to ' +
  `${SHEET_LIMITS.name} characters without [ ] : * ? / \\ and unique in the workbook. cells holds ` +
  'each filled cell by its A1 address in capitals, such as "B4". columns gives widths in pixels ' +
  'by column letters, {"A": 140, "B": 96} (92 when left out); rows gives heights in pixels by ' +
  'row number, {"1": 34} (30 when left out). merges lists ranges merged into one cell, ' +
  '["A1:D1"], which must not overlap; the top left cell holds the value. freeze is {"rows": 1, ' +
  '"columns": 1}, the rows at the top and columns at the left that stay in view. formats lists ' +
  '{"range": "B2:E9", "style": "money"} laid under the cells\' own styles, the way to format ' +
  `whole columns or blocks. hidden true gives the sheet no tab ("very" as in Excel); ` +
  'hiddenRows lists rows out of sight, ["5", "8:12"], and hiddenColumns columns, ["C", "F:H"]. ' +
  'What is hidden still counts in formulas and is left out of CSV and PDF exports; tell the user ' +
  'before you show or hide anything. protection, on a sheet or the workbook, is how an Excel file ' +
  `is protected: leave it as it is. Limits: ${SHEET_LIMITS.rows} rows and ${SHEET_LIMITS.columns} ` +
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
  'formula as {"v": "=..."}. A number from a CSV file may have "text", how the file writes it, ' +
  'such as {"v": 1.1, "text": "1.10"}; it no longer counts once v is another number. Dates are numbers as Excel counts them (days since 1899-12-30) ' +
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
  `style one of ${BORDER_STYLES.join(', ')}. unlocked and hideFormula come from a protected Excel ` +
  `sheet and stay as they are. Keep it plain: a bold header row on a light fill, ` +
  'numbers formatted, a total row with a line above it.'

const CHARTS =
  "charts lists a sheet's charts, drawn over its grid from its own cells and kept as charts in " +
  `Excel: at most ${SHEET_LIMITS.charts}, each {"type", "data", "at", "title", "by", "width", ` +
  `"height", "legend", "hiddenCells"}. type is one of ${CHART_TYPES.join(', ')} (column draws upright bars, bar ` +
  'flat ones). data is the block of cells it reads, such as "A1:C7", on the same sheet: by ' +
  'default the first row names the series and the first column holds the categories, each other ' +
  'column a series; "by": "rows" turns that round, the first column naming the series. A pie ' +
  'draws the first series. Values are numbers or formulas; text and empty cells are gaps. at is ' +
  'the cell its top left corner sits on, such as "E2", best beside the data rather than over it. ' +
  `width and height are in pixels, ${CHART_WIDTH} by ${CHART_HEIGHT} when left out. title is ` +
  "optional; legend shows the series' names, on by default for a pie or more than one series; " +
  'hiddenCells true also draws rows and columns that are filtered out or hidden. ' +
  'Example: "charts": [{"type": "column", "data": "A1:D5", "at": "F2", "title": "Spend by team"}].'

const FILTERS =
  'filter is a sheet\'s filter, at most one, as in Excel: {"range": "A1:D40", "columns": {...}}. ' +
  'range covers the rows it filters with their header row first, which keeps the dropdowns. ' +
  'columns says what each filtered column keeps, by column letters inside range, and may be left ' +
  'out to give the dropdowns without hiding anything. A column is {"values": ["Desktop", "Web"], ' +
  '"blank": false}, keeping rows whose cell shows one of the texts (blank keeps empty cells), or ' +
  `{"rules": [{"op": ">=", "value": 1000}], "and": true}, one or two rules with op one of ` +
  `${FILTER_OPERATORS.join(' ')} against a number or a text, both rules having to hold when and ` +
  'is true, else either. A row shows when every filtered column keeps it. Example: "filter": ' +
  '{"range": "A1:C20", "columns": {"C": {"rules": [{"op": ">", "value": 10000}]}}}.'

export const sheetType: TypePackage = {
  name: 'sheet',
  title: 'Sheet',
  summary:
    'A spreadsheet of numbers or lists: sheets of cells with formulas, formats, filters and ' +
    'charts in JSON, ' +
    'exported to Excel, CSV and PDF.',
  formats: { 1: { check: checkSheet } },
  guidance: GUIDANCE,
  references: {
    workbook: { title: 'The workbook', text: WORKBOOK },
    cells: { title: 'Cells and formulas', text: CELLS },
    styles: { title: 'Styles', text: STYLES },
    charts: { title: 'Charts', text: CHARTS },
    filters: { title: 'Filters', text: FILTERS },
  },
  capabilities: ['content'],
  exports: ['xlsx', 'csv', 'pdf'],
}
