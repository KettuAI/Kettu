import { describe, expect, it } from 'vitest'
import { DOCX_TYPE, isTooLargeToShow, OFFICE_PREVIEW_LIMIT, XLSX_TYPE } from './media'

describe('isTooLargeToShow', () => {
  const over = OFFICE_PREVIEW_LIMIT + 1

  it('leaves out an Office file over the limit', () => {
    expect(isTooLargeToShow({ mimeType: XLSX_TYPE, size: OFFICE_PREVIEW_LIMIT })).toBe(false)
    expect(isTooLargeToShow({ mimeType: XLSX_TYPE, size: over })).toBe(true)
    expect(isTooLargeToShow({ mimeType: DOCX_TYPE, size: over })).toBe(true)
  })

  it('has no limit of its own for a PDF or a video', () => {
    expect(isTooLargeToShow({ mimeType: 'application/pdf', size: over })).toBe(false)
    expect(isTooLargeToShow({ mimeType: 'video/mp4', size: over })).toBe(false)
  })

  it('leaves out what is too large for this client, whatever its kind', () => {
    expect(isTooLargeToShow({ mimeType: 'image/png', size: 1, tooLarge: true })).toBe(true)
  })
})
