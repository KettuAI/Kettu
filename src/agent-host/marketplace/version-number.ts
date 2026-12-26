// Who gives a new version its number: the item's files, the release it comes from, Kettu, or the
// publisher.

import type { PublishKind } from '@shared/market-publish'
import { tagVersion, type GithubItem } from './github-fields'
import type { FolderCheck } from './publish-check'

/** A skill and a workflow have no version of their own: Kettu numbers them. */
export function numbered(kind: PublishKind | null | undefined): boolean {
  return kind === 'skill' || kind === 'workflow'
}

/** Whether the publisher picks the number: neither the files nor a release name one. */
export function picksVersion(of: {
  check: Pick<FolderCheck, 'kind' | 'version'>
  github: Pick<GithubItem, 'tag'> | null
}): boolean {
  if (of.check.kind === 'theme') return of.check.version === null
  return numbered(of.check.kind) && !(of.github && tagVersion(of.github.tag) !== null)
}
