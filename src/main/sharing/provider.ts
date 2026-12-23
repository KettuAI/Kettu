// What a target for sharing does with an artifact's page. Cloudflare is the only one so far; another
// target is another class behind this interface, not another flow.

import type { ShareAccess, SharingFailure } from '@shared/sharing'

/** A file of a page to publish, by its path from the page's root, such as `index.html`. */
export interface PageFile {
  path: string
  bytes: Uint8Array
}

/** A published page: where it opens, what the target knows it by, and who can open it. */
export interface Published {
  url: string
  ref: string
  access: ShareAccess
  code: string | null
}

export interface SharingProvider {
  /** Puts the page and its files online at a new URL, at the level a target with levels takes. */
  publish(
    files: readonly PageFile[],
    headers: Record<string, string>,
    access: ShareAccess,
    code?: string,
  ): Promise<Published>
  /** Replaces the page at the same URL; the one it replaces is no longer reachable. */
  update(ref: string, files: readonly PageFile[], headers: Record<string, string>): Promise<void>
  /** Takes the page down; one the target no longer has counts as done. */
  unpublish(ref: string): Promise<void>
  /** Which of these pages the target still has. */
  existing(refs: readonly string[]): Promise<Set<string>>
}

/** A request to a target that failed, by why, with the target's own words when it gave any. */
export class SharingError extends Error {
  constructor(
    readonly failure: SharingFailure,
    message: string,
    readonly detail: string | null = null,
    /** The target may have done what was asked although nothing usable came back. */
    readonly uncertain = false,
  ) {
    super(message)
    this.name = 'SharingError'
  }
}

/**
 * A publish failed after a remote resource may have been created, and deleting it during rollback
 * also failed. The caller keeps `ref` for later cleanup or retry instead of losing track of it.
 */
export class PublishRollbackError extends SharingError {
  constructor(
    readonly ref: string,
    readonly publishError: unknown,
    readonly rollbackError: unknown,
  ) {
    const failure: SharingFailure =
      publishError instanceof SharingError ? publishError.failure : 'failed'
    const publishDetail =
      publishError instanceof SharingError
        ? (publishError.detail ?? publishError.message)
        : publishError instanceof Error
          ? publishError.message
          : String(publishError)
    const rollbackDetail =
      rollbackError instanceof SharingError
        ? (rollbackError.detail ?? rollbackError.message)
        : rollbackError instanceof Error
          ? rollbackError.message
          : String(rollbackError)
    const detail = `${publishDetail} (cleanup of Worker ${ref} also failed: ${rollbackDetail})`
    super(failure, detail, detail)
    this.name = 'PublishRollbackError'
  }
}
