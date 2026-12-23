// Checks the parameters of the artifact and comment calls.

import {
  COMMENT_CHARS,
  COMMENTS_PER_THREAD,
  NODES_PER_ANCHOR,
  THREAD_ID,
  type CommentAnchor,
  type SentCommentRef,
  type SentThreadScope,
} from '@shared/artifact-comments'
import { artifactPathProblem, isHtmlPath } from '@shared/artifact-files'
import { DOCUMENT_ENTRY } from '@shared/artifact-document-anchors'
import { SNIPPET_CHARS } from '@shared/artifact-runtime/page-messages'
import { ARTIFACT_ID, longer } from '@shared/artifacts'
import { isDiagramId } from '@shared/diagram/format'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { type Fields, string, ID_CHARS, fields, version } from './fields'

export function artifactId(o: Fields): string {
  const value = string(o, 'id', ID_CHARS)
  if (!ARTIFACT_ID.test(value)) throw invalidParams('id is not an artifact id')
  return value
}

const ELEMENT_TAG = /^[a-z][a-z0-9-]{0,31}$/

const PAGE_NAME_CHARS = 200

const MAX_OFFSET = 64 * 1024 * 1024

export const SENT_THREADS = 1_000

export function htmlPath(o: Fields, key: string): string {
  const value = o[key]
  if (typeof value !== 'string' || artifactPathProblem(value) !== null || !isHtmlPath(value)) {
    throw invalidParams(`${key} must be the path of one of the artifact's HTML files`)
  }
  return value
}

export function offset(o: Fields, key: string): number {
  const value = o[key]
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > MAX_OFFSET) {
    throw invalidParams(`${key} must be an offset in the file`)
  }
  return value as number
}

export function threadId(o: Fields): string {
  const value = string(o, 'threadId', ID_CHARS)
  if (!THREAD_ID.test(value)) throw invalidParams('threadId is not a thread id')
  return value
}

export function commentIndex(o: Fields): number {
  const value = o.commentN
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidParams('commentN must be a non-negative integer')
  }
  return value
}

export function sentCommentsList(value: unknown, threadIds: readonly string[]): SentThreadScope[] {
  if (!Array.isArray(value) || value.length > SENT_THREADS) {
    throw invalidParams(`sentComments must list at most ${SENT_THREADS} threads`)
  }
  const allowed = new Set(threadIds)
  const seen = new Set<string>()
  const scopes: SentThreadScope[] = []
  for (const item of value) {
    const entry = fields(item)
    const id = threadId(entry)
    if (!allowed.has(id)) {
      throw invalidParams('sentComments threadId must appear in threadIds')
    }
    if (seen.has(id)) {
      throw invalidParams('sentComments must not repeat a threadId')
    }
    seen.add(id)
    const rawComments = entry.comments
    if (!Array.isArray(rawComments) || rawComments.length > COMMENTS_PER_THREAD) {
      throw invalidParams(`sentComments.comments must list at most ${COMMENTS_PER_THREAD} items`)
    }
    const comments: SentCommentRef[] = []
    for (const rawRef of rawComments) {
      const ref = fields(rawRef)
      const n = ref.n
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
        throw invalidParams('sentComments comment n must be a non-negative integer')
      }
      if (ref.createdAt !== undefined) {
        if (
          typeof ref.createdAt !== 'number' ||
          !Number.isSafeInteger(ref.createdAt) ||
          ref.createdAt < 0
        ) {
          throw invalidParams('sentComments comment createdAt must be a non-negative integer')
        }
        comments.push({ n, createdAt: ref.createdAt })
      } else {
        comments.push({ n })
      }
    }
    scopes.push({ threadId: id, comments })
  }
  return scopes
}

export function commentBody(o: Fields): string {
  const value = o.body
  if (typeof value !== 'string' || value.trim() === '' || longer(value, COMMENT_CHARS)) {
    throw invalidParams(t('validate.commentBody', { max: COMMENT_CHARS }))
  }
  return value
}

/** An anchor's file: one of the artifact's HTML files, or a document's Markdown. */
function anchorPath(o: Fields): string {
  return o.path === DOCUMENT_ENTRY ? DOCUMENT_ENTRY : htmlPath(o, 'path')
}

function anchorNodes(value: unknown): NonNullable<CommentAnchor['nodes']> {
  const o = fields(value)
  const { page, ids } = o
  if (!isDiagramId(page)) throw invalidParams('anchor.nodes.page must be the id of a page')
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > NODES_PER_ANCHOR ||
    !ids.every(isDiagramId) ||
    new Set(ids).size !== ids.length
  ) {
    throw invalidParams(`anchor.nodes.ids must be 1 to ${NODES_PER_ANCHOR} different node ids`)
  }
  return { page, ids }
}

/** A new thread's anchor: what the page reported, checked and capped; never already missing. */
export function commentAnchor(value: unknown): CommentAnchor {
  const o = fields(value)
  let page: CommentAnchor['page'] = null
  if (o.page !== null) {
    const p = fields(o.page)
    const number = p.number
    if (!Number.isSafeInteger(number) || (number as number) < 1 || (number as number) > 9_999) {
      throw invalidParams('anchor.page.number must be a page number')
    }
    if (p.name !== null && (typeof p.name !== 'string' || longer(p.name, PAGE_NAME_CHARS))) {
      throw invalidParams(`anchor.page.name must be text of at most ${PAGE_NAME_CHARS} characters`)
    }
    page = { number: number as number, name: p.name as string | null }
  }
  const tag = o.tag
  if (tag !== null && (typeof tag !== 'string' || !ELEMENT_TAG.test(tag))) {
    throw invalidParams('anchor.tag must be an element name')
  }
  if (typeof o.text !== 'string' || longer(o.text, SNIPPET_CHARS)) {
    throw invalidParams(`anchor.text must be text of at most ${SNIPPET_CHARS} characters`)
  }
  return {
    version: version(o, 'version'),
    path: anchorPath(o),
    page,
    offset: o.offset === null ? null : offset(o, 'offset'),
    tag: tag as string | null,
    text: o.text,
    ...(o.nodes === undefined ? {} : { nodes: anchorNodes(o.nodes) }),
    missing: false,
  }
}
