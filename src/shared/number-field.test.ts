// Unit tests for the shared select-or-type number field helpers, specs, and size migrations.

import { describe, expect, it } from 'vitest'
import {
  ALL_SETTINGS_NUMBER_FIELDS,
  AUTOFIX_FAILURES_NUMBER_FIELD,
  BOT_CONCURRENT_NUMBER_FIELD,
  CODE_SIZE_NUMBER_FIELD,
  MAX_NUMBER_FIELD_PRESETS,
  STARTED_LIMIT_NUMBER_FIELDS,
  TERMINAL_SIZE_NUMBER_FIELD,
  TEXT_SIZE_NUMBER_FIELD,
  UI_SIZE_NUMBER_FIELD,
  WORKFLOW_STEPS_NUMBER_FIELD,
  ZOOM_NUMBER_FIELD,
  buildNumberFieldMenuItems,
  formatNumberFieldRange,
  formatNumberValue,
  hasTrailingUnit,
  isNumberFieldDraftInvalid,
  isPartialNumberPrefix,
  parseNumberFieldText,
  resolveNumberFieldCommit,
  resolveNumberFieldSubmit,
} from './number-field'
import {
  DEFAULT_CODE_SIZE,
  DEFAULT_SETTINGS,
  DEFAULT_TERMINAL_FONT_SIZE,
  DEFAULT_TEXT_SIZE,
  ZOOM_LEVELS,
  isCodeSize,
  isTerminalFontSize,
  isTextSize,
  isZoomLevel,
  migrateCodeSize,
  normalizeCodeSize,
  normalizeTextSize,
  normalizeZoom,
  stepZoom,
} from './settings'

describe('NumberField specifications and preset invariants', () => {
  it('keeps every Settings number field at or under 10 total menu items with sorted in-range presets', () => {
    for (const [name, spec] of Object.entries(ALL_SETTINGS_NUMBER_FIELDS)) {
      const items = buildNumberFieldMenuItems(spec, 'No limit')
      expect(items.length, `${name} menu item count`).toBeLessThanOrEqual(MAX_NUMBER_FIELD_PRESETS)
      expect(items.length, `${name} non-empty menu`).toBeGreaterThan(0)

      // Numeric presets are strictly ascending, unique, and within [min, max].
      for (let i = 0; i < spec.presets.length; i++) {
        const preset = spec.presets[i]!
        expect(Number.isInteger(preset), `${name} preset integer`).toBe(true)
        expect(preset, `${name} preset >= min`).toBeGreaterThanOrEqual(spec.min)
        expect(preset, `${name} preset <= max`).toBeLessThanOrEqual(spec.max)
        if (i > 0) {
          expect(preset, `${name} presets strictly ascending`).toBeGreaterThan(spec.presets[i - 1]!)
        }
      }

      // Exactly one item is marked Default so resetting is always picking the Default item.
      const defaults = items.filter((item) => item.isDefault)
      expect(defaults, `${name} single default`).toHaveLength(1)
      expect(defaults[0]!.value).toBe(spec.defaultValue)

      if (spec.allowEmpty) {
        expect(items[0]!.value, `${name} No limit is first preset`).toBeNull()
        expect(items[0]!.label).toBe('No limit')
      }
    }
  })

  it('matches the approved ranges, defaults, units, and preset lists for all four sizes', () => {
    expect(ZOOM_NUMBER_FIELD).toEqual({
      min: 50,
      max: 200,
      defaultValue: 100,
      unit: '%',
      presets: [80, 90, 100, 110, 125, 150, 175, 200],
    })
    expect(TEXT_SIZE_NUMBER_FIELD).toEqual({
      min: 12,
      max: 22,
      defaultValue: 15,
      unit: 'px',
      presets: [12, 13, 14, 15, 16, 17, 18, 20, 22],
    })
    expect(CODE_SIZE_NUMBER_FIELD).toEqual({
      min: 10,
      max: 20,
      defaultValue: 12,
      unit: 'px',
      presets: [10, 11, 12, 13, 14, 15, 16, 18, 20],
    })
    expect(TERMINAL_SIZE_NUMBER_FIELD).toEqual({
      min: 9,
      max: 24,
      defaultValue: 13,
      unit: 'px',
      presets: [10, 11, 12, 13, 14, 15, 16, 18, 20, 24],
    })
    expect(WORKFLOW_STEPS_NUMBER_FIELD.min).toBe(1)
    expect(WORKFLOW_STEPS_NUMBER_FIELD.max).toBe(12)
    expect(WORKFLOW_STEPS_NUMBER_FIELD.defaultValue).toBe(6)
    expect(AUTOFIX_FAILURES_NUMBER_FIELD.min).toBe(1)
    expect(AUTOFIX_FAILURES_NUMBER_FIELD.max).toBe(20)
    expect(AUTOFIX_FAILURES_NUMBER_FIELD.defaultValue).toBe(3)
    expect(BOT_CONCURRENT_NUMBER_FIELD.allowEmpty).toBe(true)
    expect(BOT_CONCURRENT_NUMBER_FIELD.defaultValue).toBeNull()
    expect(STARTED_LIMIT_NUMBER_FIELDS.working.allowEmpty).toBe(true)
    expect(STARTED_LIMIT_NUMBER_FIELDS.reports.allowEmpty).toBe(true)
    expect(STARTED_LIMIT_NUMBER_FIELDS.unarchived.allowEmpty).toBe(true)
  })
})

describe('NumberField formatting, parsing, prefix validation, and commit resolution', () => {
  it('formats numbers with a space before the unit, matching menu items', () => {
    expect(formatNumberValue(13, { unit: 'px' })).toBe('13 px')
    expect(formatNumberValue(100, { unit: '%' })).toBe('100 %')
    expect(formatNumberValue(6)).toBe('6')
    expect(formatNumberValue(null, { emptyLabel: 'No limit' })).toBe('No limit')
    expect(hasTrailingUnit('100%', '%')).toBe(true)
    expect(hasTrailingUnit('13 px', 'px')).toBe(true)
    expect(hasTrailingUnit('13', 'px')).toBe(false)
    expect(hasTrailingUnit('', 'px')).toBe(false)
  })

  it('parses in-range whole numbers with optional matching unit and rejects out-of-range or malformed text', () => {
    expect(parseNumberFieldText('13', TERMINAL_SIZE_NUMBER_FIELD)).toBe(13)
    expect(parseNumberFieldText('9', TERMINAL_SIZE_NUMBER_FIELD)).toBe(9)
    expect(parseNumberFieldText('24', TERMINAL_SIZE_NUMBER_FIELD)).toBe(24)
    expect(parseNumberFieldText('14 px', TERMINAL_SIZE_NUMBER_FIELD)).toBe(14)
    expect(parseNumberFieldText('14px', TERMINAL_SIZE_NUMBER_FIELD)).toBe(14)
    expect(parseNumberFieldText('125%', ZOOM_NUMBER_FIELD)).toBe(125)
    expect(parseNumberFieldText('125 %', ZOOM_NUMBER_FIELD)).toBe(125)

    for (const bad of ['', ' ', '8', '25', '-5', '12.5', '14em', 'abc', '999']) {
      expect(parseNumberFieldText(bad, TERMINAL_SIZE_NUMBER_FIELD)).toBeNull()
    }
    for (const bad of ['49', '201', '100px', '0', 'abc']) {
      expect(parseNumberFieldText(bad, ZOOM_NUMBER_FIELD)).toBeNull()
    }
  })

  it('avoids false red flashes on valid multi-digit prefixes while flagging impossible input and submitted out-of-range values', () => {
    // Zoom 50-200: "1" and "12" can become 100-199, so they stay quiet while typing...
    expect(isPartialNumberPrefix('1', ZOOM_NUMBER_FIELD)).toBe(true)
    expect(isPartialNumberPrefix('12', ZOOM_NUMBER_FIELD)).toBe(true)
    expect(isNumberFieldDraftInvalid('12', false, ZOOM_NUMBER_FIELD)).toBe(false)
    // ...but turn red once submitted via Enter or blur.
    expect(isNumberFieldDraftInvalid('12', true, ZOOM_NUMBER_FIELD)).toBe(true)

    // Impossible prefixes turn red right away while typing.
    expect(isPartialNumberPrefix('4', ZOOM_NUMBER_FIELD)).toBe(false)
    expect(isPartialNumberPrefix('250', ZOOM_NUMBER_FIELD)).toBe(false)
    expect(isPartialNumberPrefix('0', ZOOM_NUMBER_FIELD)).toBe(false)
    expect(isPartialNumberPrefix('abc', ZOOM_NUMBER_FIELD)).toBe(false)
    expect(isNumberFieldDraftInvalid('250', false, ZOOM_NUMBER_FIELD)).toBe(true)
    expect(isNumberFieldDraftInvalid('abc', false, ZOOM_NUMBER_FIELD)).toBe(true)

    // Terminal 9-24: "1" (10-19) and "2" (20-24) are valid prefixes; "5" and "25" are not.
    expect(isPartialNumberPrefix('1', TERMINAL_SIZE_NUMBER_FIELD)).toBe(true)
    expect(isPartialNumberPrefix('2', TERMINAL_SIZE_NUMBER_FIELD)).toBe(true)
    expect(isPartialNumberPrefix('5', TERMINAL_SIZE_NUMBER_FIELD)).toBe(false)
    expect(isPartialNumberPrefix('25', TERMINAL_SIZE_NUMBER_FIELD)).toBe(false)
    expect(isNumberFieldDraftInvalid('5', false, TERMINAL_SIZE_NUMBER_FIELD)).toBe(true)
    expect(isNumberFieldDraftInvalid('1', true, TERMINAL_SIZE_NUMBER_FIELD)).toBe(true)
    expect(isNumberFieldDraftInvalid('13', true, TERMINAL_SIZE_NUMBER_FIELD)).toBe(false)
  })

  it('commits in-range values, refuses out-of-range values without saving, and handles No limit / empty inputs', () => {
    // Required numeric field (Terminal 9-24):
    expect(resolveNumberFieldCommit('16', 13, TERMINAL_SIZE_NUMBER_FIELD)).toEqual({
      status: 'commit',
      value: 16,
      changed: true,
    })
    expect(resolveNumberFieldCommit('13', 13, TERMINAL_SIZE_NUMBER_FIELD)).toEqual({
      status: 'commit',
      value: 13,
      changed: false,
    })
    expect(resolveNumberFieldCommit('8', 13, TERMINAL_SIZE_NUMBER_FIELD)).toEqual({
      status: 'invalid',
    })
    expect(resolveNumberFieldCommit('25', 13, TERMINAL_SIZE_NUMBER_FIELD)).toEqual({
      status: 'invalid',
    })
    expect(resolveNumberFieldCommit('abc', 13, TERMINAL_SIZE_NUMBER_FIELD)).toEqual({
      status: 'invalid',
    })
    // Clearing a non-nullable field reverts cleanly to the last valid value without saving.
    expect(resolveNumberFieldCommit('   ', 13, TERMINAL_SIZE_NUMBER_FIELD)).toEqual({
      status: 'revert',
    })

    // Nullable field (Sessions agents start / Bot concurrent sessions): empty commits null ("No limit").
    const workingSpec = STARTED_LIMIT_NUMBER_FIELDS.working
    expect(resolveNumberFieldCommit('', 4, workingSpec)).toEqual({
      status: 'commit',
      value: null,
      changed: true,
    })
    expect(resolveNumberFieldCommit('   ', null, workingSpec)).toEqual({
      status: 'commit',
      value: null,
      changed: false,
    })
    expect(resolveNumberFieldCommit('7', null, workingSpec)).toEqual({
      status: 'commit',
      value: 7,
      changed: true,
    })
    expect(resolveNumberFieldCommit('0', 4, workingSpec)).toEqual({ status: 'invalid' })
    expect(resolveNumberFieldCommit('101', 4, workingSpec)).toEqual({ status: 'invalid' })
  })

  it('formats unit-aware allowed ranges and reverts out-of-range submissions to the active value with a range hint', () => {
    expect(formatNumberFieldRange(UI_SIZE_NUMBER_FIELD)).toBe('12–16 px')
    expect(formatNumberFieldRange(TEXT_SIZE_NUMBER_FIELD)).toBe('12–22 px')
    expect(formatNumberFieldRange(CODE_SIZE_NUMBER_FIELD)).toBe('10–20 px')
    expect(formatNumberFieldRange(TERMINAL_SIZE_NUMBER_FIELD)).toBe('9–24 px')
    expect(formatNumberFieldRange(ZOOM_NUMBER_FIELD)).toBe('50–200%')
    expect(formatNumberFieldRange(WORKFLOW_STEPS_NUMBER_FIELD)).toBe('1–12')

    // Valid values commit with no range hint.
    expect(resolveNumberFieldSubmit('14', 13, UI_SIZE_NUMBER_FIELD)).toEqual({
      status: 'commit',
      value: 14,
      changed: true,
      showRangeHint: false,
    })
    expect(resolveNumberFieldSubmit('125%', 100, ZOOM_NUMBER_FIELD)).toEqual({
      status: 'commit',
      value: 125,
      changed: true,
      showRangeHint: false,
    })

    // Out-of-range or malformed inputs revert to the committed value and request the range hint.
    for (const bad of ['11', '17', '20', '999', '0', '-5', '12.5', 'abc']) {
      expect(resolveNumberFieldSubmit(bad, 13, UI_SIZE_NUMBER_FIELD)).toEqual({
        status: 'revert',
        value: 13,
        showRangeHint: true,
      })
    }
    for (const bad of ['49', '201', '10', '300', '0', '1', 'abc']) {
      expect(resolveNumberFieldSubmit(bad, 100, ZOOM_NUMBER_FIELD)).toEqual({
        status: 'revert',
        value: 100,
        showRangeHint: true,
      })
    }

    // Empty input on a required field reverts silently; on an allowEmpty field commits null.
    expect(resolveNumberFieldSubmit('   ', 13, UI_SIZE_NUMBER_FIELD)).toEqual({
      status: 'revert',
      value: 13,
      showRangeHint: false,
    })
    expect(resolveNumberFieldSubmit('', 4, STARTED_LIMIT_NUMBER_FIELDS.working)).toEqual({
      status: 'commit',
      value: null,
      changed: true,
      showRangeHint: false,
    })
    expect(resolveNumberFieldSubmit('0', 4, STARTED_LIMIT_NUMBER_FIELDS.working)).toEqual({
      status: 'revert',
      value: 4,
      showRangeHint: true,
    })
  })
})

describe('Size defaults, migrations, and zoom stepping', () => {
  it('defaults text size to 15, code size to 12, terminal size to 13, and zoom to 100%', () => {
    expect(DEFAULT_TEXT_SIZE).toBe(15)
    expect(DEFAULT_CODE_SIZE).toBe(12)
    expect(DEFAULT_TERMINAL_FONT_SIZE).toBe(13)
    expect(DEFAULT_SETTINGS.appearance.uiSize).toBe(13)
    expect(DEFAULT_SETTINGS.appearance.textSize).toBe(15)
    expect(DEFAULT_SETTINGS.appearance.codeSize).toBe(12)
    expect(DEFAULT_SETTINGS.terminal.fontSize).toBe(13)
    expect(DEFAULT_SETTINGS.appearance.zoom).toBe(1)
  })

  it('migrates legacy text sizes (small/default/large -> 14/15/16) and code sizes (-1/0/+1 and small/default/large -> 11/12/13)', () => {
    expect(normalizeTextSize('small')).toBe(14)
    expect(normalizeTextSize('default')).toBe(15)
    expect(normalizeTextSize('large')).toBe(16)
    expect(normalizeTextSize(12)).toBe(12)
    expect(normalizeTextSize(22)).toBe(22)
    expect(normalizeTextSize(11)).toBeNull()
    expect(normalizeTextSize(23)).toBeNull()
    expect(isTextSize(15)).toBe(true)
    expect(isTextSize('default')).toBe(false)

    expect(normalizeCodeSize('small')).toBe(11)
    expect(normalizeCodeSize('default')).toBe(12)
    expect(normalizeCodeSize('large')).toBe(13)
    expect(migrateCodeSize(-1)).toBe(11)
    expect(migrateCodeSize(0)).toBe(12)
    expect(migrateCodeSize(1)).toBe(13)
    expect(migrateCodeSize('small')).toBe(11)
    expect(migrateCodeSize('default')).toBe(12)
    expect(migrateCodeSize('large')).toBe(13)
    expect(migrateCodeSize(10)).toBe(10)
    expect(migrateCodeSize(20)).toBe(20)
    // Patch normalization rejects out-of-range integers like -1/0/1; only stored migration accepts them.
    expect(normalizeCodeSize(-1)).toBeNull()
    expect(normalizeCodeSize(0)).toBeNull()
    expect(normalizeCodeSize(1)).toBeNull()
    expect(isCodeSize(12)).toBe(true)
    expect(isCodeSize(9)).toBe(false)

    expect(isTerminalFontSize(9)).toBe(true)
    expect(isTerminalFontSize(12)).toBe(true)
    expect(isTerminalFontSize(13)).toBe(true)
    expect(isTerminalFontSize(14)).toBe(true)
    expect(isTerminalFontSize(24)).toBe(true)
    expect(isTerminalFontSize(8)).toBe(false)
    expect(isTerminalFontSize(25)).toBe(false)
  })

  it('accepts whole-percent zoom factors 50%-200% and steps monotonically through the 8 zoom presets', () => {
    expect(ZOOM_LEVELS).toEqual([0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2])
    expect(normalizeZoom(0.5)).toBe(0.5)
    expect(normalizeZoom(1.15)).toBe(1.15)
    expect(normalizeZoom(2)).toBe(2)
    expect(normalizeZoom(0.49)).toBeNull()
    expect(normalizeZoom(2.01)).toBeNull()
    expect(normalizeZoom(1.155)).toBeNull()
    expect(isZoomLevel(1.75)).toBe(true)
    expect(isZoomLevel(2.5)).toBe(false)

    // Cmd+= steps up through presets and clamps at 200%.
    expect(stepZoom(0.8, 1)).toBe(0.9)
    expect(stepZoom(1, 1)).toBe(1.1)
    expect(stepZoom(1.5, 1)).toBe(1.75)
    expect(stepZoom(1.75, 1)).toBe(2)
    expect(stepZoom(2, 1)).toBe(2)

    // Cmd+- steps down through presets and stays monotonic below 80%.
    expect(stepZoom(2, -1)).toBe(1.75)
    expect(stepZoom(1.75, -1)).toBe(1.5)
    expect(stepZoom(0.9, -1)).toBe(0.8)
    expect(stepZoom(0.8, -1)).toBe(0.8)
    expect(stepZoom(0.6, -1)).toBe(0.6)
    expect(stepZoom(0.6, 1)).toBe(0.8)

    // Stepping from a typed custom value jumps to the adjacent preset in that direction.
    expect(stepZoom(1.05, 1)).toBe(1.1)
    expect(stepZoom(1.05, -1)).toBe(1)
    expect(stepZoom(1.33, 1)).toBe(1.5)
    expect(stepZoom(1.33, -1)).toBe(1.25)

    // Cmd+0 resets to 100%.
    expect(stepZoom(0.6, 0)).toBe(1)
    expect(stepZoom(1.75, 0)).toBe(1)
    expect(stepZoom(2, 0)).toBe(1)
  })
})
