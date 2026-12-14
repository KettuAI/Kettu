import { describe, expect, it } from 'vitest'
import { shouldDismissUpdatedNoticeOnReleaseNotesClose } from './updates'

describe('shouldDismissUpdatedNoticeOnReleaseNotesClose (#5788)', () => {
  const updatedStatus = { current: '0.1.72', updatedFrom: '0.1.71' }

  it('auto-dismisses the sidebar updated notice when closing release notes opened from the updated context', () => {
    expect(
      shouldDismissUpdatedNoticeOnReleaseNotesClose(
        { version: '0.1.72', context: 'updated' },
        updatedStatus,
      ),
    ).toBe(true)

    // Version strings with a leading `v` prefix still match the running version.
    expect(
      shouldDismissUpdatedNoticeOnReleaseNotesClose(
        { version: 'v0.1.72', context: 'updated' },
        updatedStatus,
      ),
    ).toBe(true)
  })

  it('leaves Settings > About and pending-update dialogs unaffected when closed', () => {
    expect(
      shouldDismissUpdatedNoticeOnReleaseNotesClose(
        { version: '0.1.72', context: 'about' },
        updatedStatus,
      ),
    ).toBe(false)

    expect(
      shouldDismissUpdatedNoticeOnReleaseNotesClose(
        { version: '0.1.73', context: 'pending' },
        updatedStatus,
      ),
    ).toBe(false)
  })

  it('returns false when no updated notice is active or the viewed version differs', () => {
    expect(
      shouldDismissUpdatedNoticeOnReleaseNotesClose(
        { version: '0.1.72', context: 'updated' },
        { current: '0.1.72', updatedFrom: null },
      ),
    ).toBe(false)

    expect(
      shouldDismissUpdatedNoticeOnReleaseNotesClose(
        { version: '0.1.71', context: 'updated' },
        updatedStatus,
      ),
    ).toBe(false)

    expect(shouldDismissUpdatedNoticeOnReleaseNotesClose(null, updatedStatus)).toBe(false)
    expect(
      shouldDismissUpdatedNoticeOnReleaseNotesClose(
        { version: '0.1.72', context: 'updated' },
        null,
      ),
    ).toBe(false)
  })
})
