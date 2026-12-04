import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  deletedToast: vi.fn(),
  deleteArtifact: vi.fn<(id: string) => Promise<void>>(),
  restoreArtifact: vi.fn<(id: string) => Promise<void>>(),
  eraseArtifact: vi.fn<(id: string) => Promise<void>>(),
  isConnected: vi.fn<(id: string) => boolean>(),
  hostName: vi.fn<(id: string) => string | null>(),
  unpublish: vi.fn<(id: string) => Promise<{ status: unknown } | { failed: string }>>(),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: mocks.toast,
}))

vi.mock('@renderer/lib/i18n', () => ({
  i18n: {
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  },
}))

vi.mock('@renderer/lib/host', () => ({
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/stores/artifacts', () => ({
  deleteArtifact: mocks.deleteArtifact,
  restoreArtifact: mocks.restoreArtifact,
  eraseArtifact: mocks.eraseArtifact,
}))

vi.mock('./artifact-host', () => ({
  isArtifactHostConnected: mocks.isConnected,
  artifactHostNameNow: mocks.hostName,
  artifactSharing: () => ({ unpublish: mocks.unpublish }),
}))

vi.mock('./menu-entries', () => ({
  deletedToast: mocks.deletedToast,
}))

import { runBatchErase, runBatchRestore, runBatchSoftDelete } from './batch-ops'

describe('batch artifact operations', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.deleteArtifact.mockResolvedValue(undefined)
    mocks.restoreArtifact.mockResolvedValue(undefined)
    mocks.eraseArtifact.mockResolvedValue(undefined)
    mocks.isConnected.mockReturnValue(true)
    mocks.hostName.mockReturnValue(null)
    mocks.unpublish.mockResolvedValue({ status: {} })
  })

  it('soft deletes multiple artifacts and wires Undo toast to restore all moved items', async () => {
    const items = [
      { id: 'art_1', title: 'Draft A', versions: 1, published: false },
      { id: 'art_2', title: 'Draft B', versions: 2, published: false },
    ]

    const result = await runBatchSoftDelete(items)
    expect(result).toEqual({ succeededIds: ['art_1', 'art_2'], failedIds: [], firstError: null })
    expect(mocks.deleteArtifact).toHaveBeenCalledTimes(2)
    expect(mocks.toast).toHaveBeenCalledTimes(1)

    const [title, action] = mocks.toast.mock.calls[0]!
    expect(title).toContain('artifacts:batch.movedToTrash')
    expect(action).toBeDefined()

    action.onClick()
    await vi.waitFor(() => {
      expect(mocks.restoreArtifact).toHaveBeenCalledTimes(2)
    })
    expect(mocks.restoreArtifact).toHaveBeenNthCalledWith(1, 'art_1')
    expect(mocks.restoreArtifact).toHaveBeenNthCalledWith(2, 'art_2')
  })

  it('skips offline cross-host items during soft delete without aborting reachable items and keeps Undo', async () => {
    mocks.isConnected.mockImplementation((id) => id !== 'art_remote')
    mocks.hostName.mockImplementation((id) => (id === 'art_remote' ? 'Mac Studio' : null))

    const items = [
      { id: 'art_local_1', title: 'Local 1', versions: 1, published: false },
      { id: 'art_remote', title: 'Remote', versions: 1, published: false },
      { id: 'art_local_2', title: 'Local 2', versions: 1, published: false },
    ]

    const result = await runBatchSoftDelete(items)
    expect(result.succeededIds).toEqual(['art_local_1', 'art_local_2'])
    expect(result.failedIds).toEqual(['art_remote'])
    expect(result.firstError).toContain('Mac Studio')
    expect(mocks.deleteArtifact).toHaveBeenCalledTimes(2)

    const [title, action, options] = mocks.toast.mock.calls[0]!
    expect(title).toContain('artifacts:batch.movedToTrashPartial')
    expect(options).toMatchObject({ tone: 'warning' })
    expect(action).toBeDefined()
  })

  it('unpublishes published artifacts when requested and skips items whose unpublish fails', async () => {
    mocks.unpublish.mockImplementation(async (id) =>
      id === 'art_pub_fail' ? { failed: 'network' } : { status: {} },
    )

    const items = [
      { id: 'art_pub_ok', title: 'Pub OK', versions: 1, published: true },
      { id: 'art_pub_fail', title: 'Pub Fail', versions: 1, published: true },
      { id: 'art_plain', title: 'Plain', versions: 1, published: false },
    ]

    const result = await runBatchSoftDelete(items, { unpublishPublished: true })
    expect(mocks.unpublish).toHaveBeenCalledTimes(2)
    expect(mocks.deleteArtifact).toHaveBeenCalledTimes(2)
    expect(result.succeededIds).toEqual(['art_pub_ok', 'art_plain'])
    expect(result.failedIds).toEqual(['art_pub_fail'])
  })

  it('batch restores and batch erases with exact mode toasts and partial-failure resilience', async () => {
    mocks.restoreArtifact.mockImplementationOnce(async () => undefined)
    mocks.restoreArtifact.mockRejectedValueOnce(new Error('not found'))

    const restored = await runBatchRestore([{ id: 'art_1' }, { id: 'art_2' }])
    expect(restored.succeededIds).toEqual(['art_1'])
    expect(restored.failedIds).toEqual(['art_2'])
    expect(mocks.toast).toHaveBeenLastCalledWith(
      expect.stringContaining('artifacts:batch.restoredPartial'),
      undefined,
      expect.objectContaining({ tone: 'warning', description: 'not found' }),
    )

    const erased = await runBatchErase(
      [
        { id: 'art_3', title: 'Old 1', versions: 2, published: false },
        { id: 'art_4', title: 'Old 2', versions: 3, published: true },
      ],
      { mode: 'emptyTrash', unpublishPublished: true },
    )
    expect(erased).toEqual({ succeededIds: ['art_3', 'art_4'], failedIds: [], firstError: null })
    expect(mocks.unpublish).toHaveBeenCalledWith('art_4')
    expect(mocks.eraseArtifact).toHaveBeenCalledTimes(2)
    expect(mocks.toast).toHaveBeenLastCalledWith(
      expect.stringContaining('artifacts:batch.emptiedTrash'),
      undefined,
      { tone: 'success' },
    )
  })
})
