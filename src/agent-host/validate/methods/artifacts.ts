import {
  type Fields,
  fields,
  optionalFlag,
  none,
  version,
  flag,
  relativePath,
  absolutePath,
  sessionId,
  string,
  nonNegInt,
  ID_CHARS,
  optionalString,
} from '../fields'
import {
  artifactId,
  batchId,
  commentAnchor,
  commentBody,
  threadId,
  commentIndex,
  optionalBatchNote,
  SENT_THREADS,
  sentCommentsList,
  htmlPath,
  offset,
} from '../artifacts'
import { artifactPathProblem } from '@shared/artifact-files'
import { invalidParams } from '../../errors'
import { longer, ARTIFACT_TITLE_CHARS, ARTIFACT_ID } from '@shared/artifacts'
import { t } from '../../i18n'
import { projectFileProblem } from '@shared/artifact-project-file'
import { officeFileProblem } from '@shared/artifact-office-file'
import { checkedStyle, EDIT_TEXT_CHARS } from '@shared/artifact-runtime/page-messages'
import { parseArtifactPosition } from '@shared/artifact-positions'
import { PARAMS_MAX, type ParamValue } from '@shared/artifact-params'
import { EDITS_STATES, isEditsClient } from '@shared/artifact-edits'
import { type CanvasOp, parseCanvasOps, CanvasError } from '@shared/canvas-doc'
import { EXPORT_FORMATS, type ArtifactExportFormat } from '@shared/artifact-types'
import { SHEET_LIMITS, type SheetResults } from '@shared/artifact-sheet'
import {
  DIAGRAM_STARTERS,
  MAX_EMBEDDED_DIAGRAMS,
  isStarterLocale,
  type DiagramExportPictures,
  type DiagramStarter,
} from '@shared/diagram-embed'
import type { ValidatorsOf } from './types'
import { shelfPatch } from '../artifact-shelf'
import { requestShapes } from './shapes'
import type { Platform } from '@shared/platform'

/** The artifact types the caller has a viewer for, by name; a later client's may be new here. */
function knownTypes(o: Fields): { types?: string[] } {
  const { types } = o
  if (types === undefined) return {}
  if (
    !Array.isArray(types) ||
    types.length > 32 ||
    !types.every((type) => typeof type === 'string' && type.length <= 32)
  ) {
    throw invalidParams('types must be a list of artifact types')
  }
  return { types: types as string[] }
}

/** The window that saves, where it says. */
function editsClient(o: Fields): { client?: string } {
  const { client } = o
  if (client === undefined) return {}
  if (typeof client !== 'string' || !isEditsClient(client)) {
    throw invalidParams('client must name a window')
  }
  return { client }
}

const MAX_DIAGRAM_PNG_BASE64 = 8_000_000
const MAX_DIAGRAM_SVG_CHARS = 2_000_000
const MAX_DIAGRAMS_TOTAL_CHARS = 32_000_000

function checkedDiagramPictures(value: unknown): DiagramExportPictures {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidParams('diagrams must be an object of rendered diagram pictures')
  }
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > MAX_EMBEDDED_DIAGRAMS) {
    throw invalidParams(`diagrams may hold at most ${MAX_EMBEDDED_DIAGRAMS} entries`)
  }
  const out: DiagramExportPictures = {}
  let totalChars = 0
  for (const [key, raw] of entries) {
    if (key.length === 0 || key.length > 160) throw invalidParams('invalid diagram reference key')
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw invalidParams(`diagrams.${key} must be an object`)
    }
    const item = raw as Record<string, unknown>
    const width = item.width
    const height = item.height
    const title = item.title
    if (
      typeof width !== 'number' ||
      !Number.isFinite(width) ||
      width <= 0 ||
      width > 8192 ||
      typeof height !== 'number' ||
      !Number.isFinite(height) ||
      height <= 0 ||
      height > 8192
    ) {
      throw invalidParams(`diagrams.${key} must have positive width and height`)
    }
    if (typeof title !== 'string' || title.length > 300) {
      throw invalidParams(`diagrams.${key}.title must be a short string`)
    }
    const pngBase64 = item.pngBase64
    if (
      pngBase64 !== undefined &&
      (typeof pngBase64 !== 'string' ||
        pngBase64.length === 0 ||
        pngBase64.length > MAX_DIAGRAM_PNG_BASE64 ||
        !/^[A-Za-z0-9+/=]+$/.test(pngBase64))
    ) {
      throw invalidParams(`diagrams.${key}.pngBase64 must be base64 data`)
    }
    const svg = item.svg
    if (svg !== undefined && (typeof svg !== 'string' || svg.length > MAX_DIAGRAM_SVG_CHARS)) {
      throw invalidParams(`diagrams.${key}.svg must be SVG text`)
    }
    totalChars += (pngBase64?.length ?? 0) + (svg?.length ?? 0)
    if (totalChars > MAX_DIAGRAMS_TOTAL_CHARS) {
      throw invalidParams('diagrams payload exceeds maximum allowed size')
    }
    out[key] = {
      width,
      height,
      title,
      ...(pngBase64 !== undefined ? { pngBase64 } : {}),
      ...(svg !== undefined ? { svg } : {}),
    }
  }
  return out
}

/** Checks the parameters of the `artifacts.*` methods. */
export function artifactsValidators(platform: Platform): ValidatorsOf<'artifacts'> {
  const { artifact } = requestShapes(platform)
  return {
    'artifacts.list': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const deleted = optionalFlag(o, 'deleted')
      return { ...(deleted === undefined ? {} : { deleted }), ...knownTypes(o) }
    },
    'artifacts.hidden': none,
    'artifacts.shelf': none,
    'artifacts.changeShelf': (params) => ({ patch: shelfPatch(fields(params).patch) }),
    'artifacts.read': (params) => {
      const o = fields(params)
      return {
        id: artifactId(o),
        ...(o.version === undefined ? {} : { version: version(o, 'version') }),
        ...knownTypes(o),
      }
    },
    'artifacts.file': (params) => {
      const o = fields(params)
      const path = o.path
      if (typeof path !== 'string' || artifactPathProblem(path) !== null) {
        throw invalidParams("path must be a path of one of the artifact's files")
      }
      return { id: artifactId(o), version: version(o, 'version'), path }
    },
    'artifacts.content': (params) => {
      const o = fields(params)
      return {
        id: artifactId(o),
        ...(o.version === undefined ? {} : { version: version(o, 'version') }),
      }
    },
    'artifacts.versions': artifact,
    'artifacts.changes': (params) => {
      const o = fields(params)
      const from = version(o, 'from')
      const to = version(o, 'to')
      if (from === to) throw invalidParams('from and to must be two different versions')
      return { id: artifactId(o), from, to, ...knownTypes(o) }
    },
    'artifacts.rename': (params) => {
      const o = fields(params)
      const title = o.title
      if (typeof title !== 'string' || title.trim() === '' || longer(title, ARTIFACT_TITLE_CHARS)) {
        throw invalidParams(t('validate.artifactTitle', { max: ARTIFACT_TITLE_CHARS }))
      }
      return { id: artifactId(o), title }
    },
    'artifacts.saveToProject': (params) => {
      const o = fields(params)
      const path = o.path
      const problem = typeof path === 'string' ? projectFileProblem(path) : 'must be a string'
      if (problem !== null) throw invalidParams(`path ${problem}`)
      return {
        id: artifactId(o),
        version: version(o, 'version'),
        path: path as string,
        sync: flag(o, 'sync'),
        replace: flag(o, 'replace'),
      }
    },
    'artifacts.stopSync': artifact,
    'artifacts.openOfficeFile': (params) => {
      const o = fields(params)
      const path = relativePath(o, 'path', platform)
      const problem = officeFileProblem(path)
      if (problem !== null) throw invalidParams(`path ${problem}`)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path,
        sync: flag(o, 'sync'),
      }
    },
    'artifacts.officeSummary': (params) => {
      const o = fields(params)
      const path = relativePath(o, 'path', platform)
      const problem = officeFileProblem(path)
      if (problem !== null) throw invalidParams(`path ${problem}`)
      return { projectPath: absolutePath(o, 'projectPath', platform), path }
    },
    'artifacts.saveBack': (params) => {
      const o = fields(params)
      const sync = optionalFlag(o, 'sync')
      const ask = optionalFlag(o, 'ask')
      const replace = optionalFlag(o, 'replace')
      return {
        id: artifactId(o),
        version: version(o, 'version'),
        ...(sync === undefined ? {} : { sync }),
        ...(ask === undefined ? {} : { ask }),
        ...(replace === undefined ? {} : { replace }),
      }
    },
    'artifacts.delete': (params) => {
      const o = fields(params)
      const permanently = optionalFlag(o, 'permanently')
      return { id: artifactId(o), ...(permanently === undefined ? {} : { permanently }) }
    },
    'artifacts.undelete': artifact,
    'artifacts.restoreVersion': (params) => {
      const o = fields(params)
      return {
        id: artifactId(o),
        version: version(o, 'version'),
        baseVersion: version(o, 'baseVersion'),
      }
    },
    'artifacts.watch': artifact,
    'artifacts.unwatch': artifact,
    'artifacts.comments': artifact,
    'artifacts.comment': (params) => {
      const o = fields(params)
      return { id: artifactId(o), anchor: commentAnchor(o.anchor), body: commentBody(o) }
    },
    'artifacts.reply': (params) => {
      const o = fields(params)
      return { id: artifactId(o), threadId: threadId(o), body: commentBody(o) }
    },
    'artifacts.resolve': (params) => {
      const o = fields(params)
      return { id: artifactId(o), threadId: threadId(o), resolved: flag(o, 'resolved') }
    },
    'artifacts.deleteComment': (params) => {
      const o = fields(params)
      return { id: artifactId(o), threadId: threadId(o) }
    },
    'artifacts.deleteCommentMessage': (params) => {
      const o = fields(params)
      return { id: artifactId(o), threadId: threadId(o), commentN: commentIndex(o) }
    },
    'artifacts.repin': (params) => {
      const o = fields(params)
      return { id: artifactId(o), threadId: threadId(o), anchor: commentAnchor(o.anchor) }
    },
    'artifacts.markSent': (params) => {
      const o = fields(params)
      const ids = o.threadIds
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > SENT_THREADS) {
        throw invalidParams(`threadIds must list 1 to ${SENT_THREADS} threads`)
      }
      const threadIds = ids.map((value: unknown) => threadId({ threadId: value }))
      const sentComments =
        o.sentComments === undefined ? undefined : sentCommentsList(o.sentComments, threadIds)
      return {
        id: artifactId(o),
        threadIds,
        sessionId: sessionId(o),
        ...(sentComments !== undefined ? { sentComments } : {}),
      }
    },
    'artifacts.commentBatches': artifact,
    'artifacts.startCommentBatch': (params) => {
      const o = fields(params)
      const ids = o.threadIds
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > SENT_THREADS) {
        throw invalidParams(`threadIds must list 1 to ${SENT_THREADS} threads`)
      }
      const threadIds = ids.map((value: unknown) => threadId({ threadId: value }))
      const sentComments =
        o.sentComments === undefined ? undefined : sentCommentsList(o.sentComments, threadIds)
      const note = optionalBatchNote(o)
      const explicitBatchId = o.batchId === undefined ? undefined : batchId(o)
      const requestId = o.requestId === undefined ? undefined : string(o, 'requestId', ID_CHARS)
      return {
        id: artifactId(o),
        threadIds,
        sessionId: sessionId(o),
        ...(sentComments !== undefined ? { sentComments } : {}),
        ...(note !== null ? { note } : {}),
        ...(explicitBatchId !== undefined ? { batchId: explicitBatchId } : {}),
        ...(requestId !== undefined ? { requestId } : {}),
      }
    },
    'artifacts.stopCommentBatch': (params) => {
      const o = fields(params)
      return { id: artifactId(o), batchId: batchId(o) }
    },
    'artifacts.reconcileCommentBatch': (params) => {
      const o = fields(params)
      const requestId = o.requestId === undefined ? undefined : string(o, 'requestId', ID_CHARS)
      return {
        id: artifactId(o),
        batchId: batchId(o),
        ...(requestId !== undefined ? { requestId } : {}),
      }
    },
    'artifacts.dismissCommentBatch': (params) => {
      const o = fields(params)
      return { id: artifactId(o), batchId: batchId(o) }
    },
    'artifacts.editCommentMessage': (params) => {
      const o = fields(params)
      return {
        id: artifactId(o),
        threadId: threadId(o),
        commentN: commentIndex(o),
        body: commentBody(o),
      }
    },
    'artifacts.editElement': (params) => {
      const o = fields(params)
      const style = o.style === null ? null : checkedStyle(o.style)
      if (o.style !== null && !style) {
        throw invalidParams('style may set only the editable properties, to values they take')
      }
      const text = o.text
      if (text !== null && (typeof text !== 'string' || text.length > EDIT_TEXT_CHARS)) {
        throw invalidParams(`text must be text of at most ${EDIT_TEXT_CHARS} characters, or null`)
      }
      if (style === null && text === null) throw invalidParams('Give a style, a text or both')
      return {
        id: artifactId(o),
        baseVersion: version(o, 'baseVersion'),
        path: htmlPath(o, 'path'),
        offset: offset(o, 'offset'),
        style,
        text: text as string | null,
        ...editsClient(o),
      }
    },
    'artifacts.view': (params) => {
      const o = fields(params)
      const page = o.page
      if (page !== null && (typeof page !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(page))) {
        throw invalidParams('page must be a canvas page id or null')
      }
      return { id: artifactId(o), page: page as string | null }
    },
    'artifacts.seen': (params) => {
      const o = fields(params)
      return { id: artifactId(o), version: version(o, 'version') }
    },
    'artifacts.position': (params) => ({ id: artifactId(fields(params)) }),
    'artifacts.keepPosition': (params) => {
      const o = fields(params)
      const position = parseArtifactPosition(o.position)
      if (!position) {
        throw invalidParams('position must be a place in the artifact, with a canvas page camera')
      }
      return { id: artifactId(o), position }
    },
    'artifacts.setParams': (params) => {
      const o = fields(params)
      const values = o.values
      if (typeof values !== 'object' || values === null || Array.isArray(values)) {
        throw invalidParams('values must be an object of parameter names and values')
      }
      const entries = Object.entries(values as Record<string, unknown>)
      if (entries.length === 0 || entries.length > PARAMS_MAX) {
        throw invalidParams(`values must set 1 to ${PARAMS_MAX} parameters`)
      }
      for (const [name, value] of entries) {
        if (!/^[a-z][a-z0-9-]{0,31}$/.test(name))
          throw invalidParams(`${name} is not a parameter name`)
        if (
          typeof value !== 'boolean' &&
          !(typeof value === 'number' && Number.isFinite(value)) &&
          !(typeof value === 'string' && value.length <= 200)
        ) {
          throw invalidParams(`${name} must be a string, a number or true or false`)
        }
      }
      return {
        id: artifactId(o),
        baseVersion: version(o, 'baseVersion'),
        path: htmlPath(o, 'path'),
        values: values as Record<string, ParamValue>,
        ...editsClient(o),
      }
    },
    'artifacts.canvas': artifact,
    'artifacts.canvasConvert': artifact,
    'artifacts.canvasSave': artifact,
    'artifacts.saveFirst': artifact,
    'artifacts.writeDiagram': (params) => {
      const o = fields(params)
      if (typeof o.text !== 'string' || o.text.length > 6 * 1024 * 1024) {
        throw invalidParams('text must be diagram JSON text')
      }
      return {
        id: artifactId(o),
        baseVersion: version(o, 'baseVersion'),
        text: o.text,
        ...editsClient(o),
      }
    },
    'artifacts.edits': (params) => {
      const o = fields(params)
      const state = EDITS_STATES.find((known) => known === o.state)
      if (!state) throw invalidParams(`state must be one of ${EDITS_STATES.join(', ')}`)
      return {
        id: artifactId(o),
        client: string(o, 'client', ID_CHARS),
        state,
        ...(o.ask === undefined ? {} : { ask: nonNegInt(o, 'ask') }),
      }
    },
    'artifacts.canvasOps': (params) => {
      const o = fields(params)
      let ops: CanvasOp[]
      try {
        ops = parseCanvasOps(o.ops)
      } catch (error) {
        if (error instanceof CanvasError) throw invalidParams(error.message)
        throw error
      }
      if (ops.length === 0) throw invalidParams('Give at least one canvas operation')
      const clientSeq = o.clientSeq
      if (typeof clientSeq !== 'number' || !Number.isSafeInteger(clientSeq) || clientSeq < 0) {
        throw invalidParams('clientSeq must be a whole number from 0')
      }
      return { id: artifactId(o), ops, client: string(o, 'client', ID_CHARS), clientSeq }
    },
    // The message is the page's, which the runtime itself checks.
    'artifacts.runtime': (params) => {
      const o = fields(params)
      const artifactId = string(o, 'artifactId', ID_CHARS)
      if (!ARTIFACT_ID.test(artifactId)) throw invalidParams('artifactId is not an artifact id')
      const stream = optionalString(o, 'stream', ID_CHARS)
      return { artifactId, message: o.message, ...(stream === undefined ? {} : { stream }) }
    },
    'artifacts.consent': (params) => {
      const o = fields(params)
      return { requestId: string(o, 'requestId', ID_CHARS), allow: flag(o, 'allow') }
    },
    'artifacts.consents': none,
    'artifacts.revokeConsent': artifact,
    'artifacts.export': (params) => {
      const o = fields(params)
      const format = o.format
      // The type decides which of them a version takes; the host refuses the others.
      const formats = new Set<unknown>(Object.values(EXPORT_FORMATS).flat())
      if (!formats.has(format)) {
        throw invalidParams(`format must be one of ${[...formats].join(', ')}`)
      }
      const sheet = o.sheet
      if (
        sheet !== undefined &&
        (!Number.isSafeInteger(sheet) ||
          (sheet as number) < 0 ||
          (sheet as number) >= SHEET_LIMITS.sheets)
      ) {
        throw invalidParams(`sheet must be a sheet's index from 0 to ${SHEET_LIMITS.sheets - 1}`)
      }
      const results = o.results
      if (
        results !== undefined &&
        (!Array.isArray(results) ||
          results.length > SHEET_LIMITS.sheets ||
          !results.every((r) => typeof r === 'object' && r !== null && !Array.isArray(r)))
      ) {
        throw invalidParams("results must be a list of each sheet's results by cell")
      }
      const diagrams = o.diagrams === undefined ? undefined : checkedDiagramPictures(o.diagrams)
      return {
        id: artifactId(o),
        version: version(o, 'version'),
        format: format as ArtifactExportFormat,
        ...(sheet !== undefined && { sheet: sheet as number }),
        // Each result is checked against the version's own formula cells when it is written.
        ...(results !== undefined && { results: results as SheetResults }),
        ...(diagrams !== undefined && { diagrams }),
      }
    },
    'artifacts.embeddedDiagrams': (params) => {
      const o = fields(params)
      return {
        id: artifactId(o),
        ...(o.version === undefined ? {} : { version: version(o, 'version') }),
      }
    },
    'artifacts.createDiagram': (params) => {
      const o = fields(params)
      const fromId = artifactId({ id: o.fromId })
      const title = o.title
      if (typeof title !== 'string' || title.trim() === '' || longer(title, ARTIFACT_TITLE_CHARS)) {
        throw invalidParams(t('validate.artifactTitle', { max: ARTIFACT_TITLE_CHARS }))
      }
      const starter = o.starter
      if (
        typeof starter !== 'string' ||
        !(DIAGRAM_STARTERS as readonly string[]).includes(starter)
      ) {
        throw invalidParams(`starter must be one of ${DIAGRAM_STARTERS.join(', ')}`)
      }
      const locale = o.locale
      if (locale !== undefined && !isStarterLocale(locale)) {
        throw invalidParams('locale must be a supported language')
      }
      return {
        fromId,
        title,
        starter: starter as DiagramStarter,
        ...(locale !== undefined ? { locale } : {}),
      }
    },
  }
}
