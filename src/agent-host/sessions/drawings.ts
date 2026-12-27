// The pictures tool calls make, followed from the call to the picture for every agent alike: a call
// that draws holds its place at once, and what its result brings, or that of the later call which
// asks for it by the id the first one gave, is put on the call that asked for the picture.
//
// A file a result names counts only when it is there, is a picture by its first bytes and was
// written since the call began, so what a tool lists or looks up never shows as made. A picture
// given as a web address is downloaded into a folder of its session's own, and goes with it.

import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  asksFor,
  drawingCall,
  drawingServer,
  failureOf,
  jobIdsOf,
  MAX_DRAWN,
  mayDraw,
  namedPictures,
  pictureAddress,
  unfenced,
  type DrawingCall,
  type ToolDrawing,
} from '@shared/drawing'
import { CARRIED_MEDIA_BYTES, mediaKindOfName, type MediaImageType } from '@shared/media'
import { isLoopbackHostLike } from '@shared/network-host'
import type { Platform } from '@shared/platform'
import type { Patch, ThreadEntry, ToolContent, ToolEntry } from '@shared/thread'
import { readBytes } from '../files'
import { t } from '../i18n'
import { imageType, isSvg } from '../media'
import { isAbsolutePath, isInside } from '../paths'
import type { BinaryHttpTransport } from '../plugin-runtime/network'
import type { LogFn } from '../storage'
import type { SessionManagerDeps } from './deps'
import { isolateCopiedEntries } from './fork'
import type { Live } from './live'

const HEAD_BYTES = 4096
const DOWNLOAD_MS = 60_000
const MAX_REDIRECTS = 3
const REDIRECTS = new Set([301, 302, 303, 307, 308])
/** A file system may keep times to the second or two. */
const TIME_SLACK_MS = 2_000
const SAFE_ID = /^[\w-]{1,128}$/

const EXTENSIONS: Partial<Record<MediaImageType, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
}

export interface DrawingsNet {
  /** Reaches public addresses only, through the user's proxy where one applies. */
  public: BinaryHttpTransport
  /** Reaches this computer, where an image server of the user's own answers. */
  local: BinaryHttpTransport
}

export interface DrawingsHost {
  /** Without a data folder, or a way to reach the network, nothing is downloaded. */
  deps(): Pick<SessionManagerDeps, 'platform' | 'userDataPath' | 'drawings'>
  now(): number
  /** The session's working folder, which a relative path starts from. */
  folder(live: Live): string
  current(live: Live): boolean
  emit(live: Live, patches: Patch[]): void
  log: LogFn
}

interface Job {
  id: string
  entryId: string
  server: string | null
}

interface Following {
  /** Calls that may be asked for their picture, by the ids their results gave. */
  jobs: Map<string, Job>
  /** Tracked job ids still awaiting a settled result, per originating draw entry. */
  pendingJobs: Map<string, Set<string>>
  startedAt: Map<string, number>
  ended: Set<string>
  /** Calls whose files are being checked or downloaded, by how many results. */
  reading: Map<string, number>
}

type Refs = Extract<ToolContent, { type: 'ref' }>[]

const isOver = (entry: ToolEntry): boolean =>
  entry.status === 'completed' || entry.status === 'failed' || entry.status === 'cancelled'

const textOf = (entry: ToolEntry): string =>
  entry.content
    .flatMap((part) => (part.type === 'markdown' ? [unfenced(part.markdown)] : []))
    .join('\n')

const picturesOf = (entry: ToolEntry): Refs =>
  entry.content.flatMap((part) => (part.type === 'ref' && part.ref.kind === 'image' ? [part] : []))

const hasPictures = (entry: ToolEntry): boolean =>
  picturesOf(entry).length > 0 ||
  entry.locations.some((location) => mediaKindOfName(location.path) === 'image')

function pictureKey(part: Refs[number]): string | null {
  if (part.ref.kind !== 'image') return null
  return 'blob' in part.ref
    ? `blob:${part.ref.mimeType}\0${part.ref.blob}`
    : `data:${part.ref.mimeType}\0${part.ref.data}`
}

function distinctPictures(existing: Refs, incoming: Refs): Refs {
  if (incoming.length === 0) return []
  const seen = new Set<string>()
  const knownBlobs = new Set<string>()
  for (const part of existing) {
    const key = pictureKey(part)
    if (key !== null) seen.add(key)
    if (part.ref.kind === 'image' && 'blob' in part.ref) {
      knownBlobs.add(`${part.ref.mimeType}\0${part.ref.blob}`)
    }
  }
  const added: Refs = []
  for (const part of incoming) {
    const key = pictureKey(part)
    if (key === null || seen.has(key)) continue
    if (part.ref.kind === 'image' && 'data' in part.ref && knownBlobs.size > 0) {
      const hash = createHash('sha256').update(Buffer.from(part.ref.data, 'base64')).digest('hex')
      if (knownBlobs.has(`${part.ref.mimeType}\0${hash}`)) continue
    }
    seen.add(key)
    added.push(part)
  }
  return added
}

const refused = (entry: ToolEntry): boolean => {
  const result = entry.permissionResult
  if (result === null || typeof result !== 'object') return result !== null
  return result.kind === 'reject_once' || result.kind === 'reject_always'
}

export class Drawings {
  private readonly following = new WeakMap<Live, Following>()

  constructor(private readonly host: DrawingsHost) {}

  private get platform(): Platform {
    return this.host.deps().platform
  }

  /** The folder that holds a folder per session. */
  private get dir(): string | undefined {
    const { userDataPath } = this.host.deps()
    return userDataPath && path.join(userDataPath, 'generated-images')
  }

  /** Follows the tool calls that `patches`, already applied, added or changed. */
  follow(live: Live, patches: readonly Patch[]): void {
    for (const patch of patches) {
      const id =
        patch.op === 'entry.add' ? patch.entry.id : patch.op === 'entry.update' ? patch.id : null
      const entry = id === null ? undefined : live.thread.byId[id]
      if (entry?.kind === 'tool' && mayDraw(entry)) this.step(live, entry)
    }
  }

  /** The turn is over: a call still without its picture will not get it by itself. */
  turnEnded(live: Live): void {
    const patches: Patch[] = []
    const state = this.following.get(live)
    const reading = state?.reading
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (entry?.kind !== 'tool' || entry.drawing?.state !== 'drawing') continue
      if (isOver(entry) && !reading?.has(id)) {
        state?.pendingJobs.delete(id)
        if (hasPictures(entry)) {
          const startedAt = state?.startedAt.get(id)
          const drawing: ToolDrawing = {
            ...entry.drawing,
            state: 'done',
            ...(startedAt !== undefined ? { ms: Math.max(0, this.host.now() - startedAt) } : {}),
          }
          delete drawing.reason
          patches.push({ op: 'entry.update', id, changes: { drawing } })
        } else {
          patches.push(this.changed(entry, { state: 'left' }))
        }
      }
    }
    if (patches.length > 0) this.host.emit(live, patches)
  }

  /** The downloaded pictures of deleted sessions go with them. */
  removed(sessionIds: readonly string[]): void {
    for (const id of sessionIds) {
      const dir = this.folderOf(id)
      if (dir === null) continue
      rm(dir, { recursive: true, force: true }).catch((error: unknown) => {
        this.host.log('warn', `Could not remove a session's pictures: ${(error as Error).message}`)
      })
    }
  }

  /** The entries a new session starts with, with the pictures they name copied to its own folder. */
  carried(sessionId: string, copied: readonly ThreadEntry[], nextId: () => string): ThreadEntry[] {
    const entries = isolateCopiedEntries(copied, nextId)
    const { dir, platform } = this
    const to = this.folderOf(sessionId)
    if (dir === undefined || to === null) return entries
    const copies = new Map<string, string>()
    const out = entries.map((entry): ThreadEntry => {
      if (entry.kind !== 'tool' || !entry.drawing) return entry
      let moved = false
      const locations = entry.locations.map((location) => {
        if (!isAbsolutePath(location.path, platform) || !isInside(location.path, dir, platform)) {
          return location
        }
        const target = path.join(to, path.basename(location.path))
        copies.set(location.path, target)
        moved = true
        return { ...location, path: target }
      })
      return moved ? { ...entry, locations } : entry
    })
    if (copies.size > 0) {
      const copy = async (): Promise<void> => {
        await mkdir(to, { recursive: true })
        await Promise.all([...copies].map(([from, target]) => copyFile(from, target)))
      }
      copy().catch((error: unknown) => {
        this.host.log('warn', `Could not copy a session's pictures: ${(error as Error).message}`)
      })
    }
    return out
  }

  private step(live: Live, entry: ToolEntry): void {
    const state = this.stateOf(live)
    if (state.ended.has(entry.id)) return
    const call = drawingCall(entry)
    const first = !state.startedAt.has(entry.id)
    if (first && !live.replaying) state.startedAt.set(entry.id, this.host.now())
    let jobs: Job[] = []
    if (!call?.certain) {
      jobs = this.jobsOf(state, entry)
      const job = jobs[0] ?? null
      if (job && entry.drawingOf === undefined) {
        this.update(live, { op: 'entry.update', id: entry.id, changes: { drawingOf: job.entryId } })
        this.reopen(live, job.entryId)
      }
    } else if (!isOver(entry) || entry.drawing === undefined) {
      const drawing: ToolDrawing = { state: 'drawing', ...call.facts }
      if (JSON.stringify(drawing) !== JSON.stringify(entry.drawing)) {
        this.update(live, { op: 'entry.update', id: entry.id, changes: { drawing } })
      }
    }
    if (!isOver(entry)) return
    state.ended.add(entry.id)
    this.finish(live, state, entry, call, jobs)
  }

  private finish(
    live: Live,
    state: Following,
    entry: ToolEntry,
    call: DrawingCall | null,
    jobs: readonly Job[],
  ): void {
    const job = jobs[0] ?? null
    const target = job?.entryId ?? entry.id
    const draws = job !== null || call?.certain === true
    if (entry.status !== 'completed') {
      if (!draws) return
      if (jobs.length > 0) this.settleJobs(state, jobs)
      if (this.stillDrawing(live, state, target)) return
      if (this.hasTargetPictures(live, target)) {
        this.finishTarget(live, target)
        return
      }
      if (entry.status === 'cancelled' || refused(entry)) {
        if (!job) this.settle(live, target, { state: 'left' })
        return
      }
      const reason = failureOf(textOf(entry))
      this.settle(live, target, { state: 'failed', ...(reason ? { reason } : {}) })
      return
    }
    const text = textOf(entry)
    const pictures = picturesOf(entry)
    if (pictures.length > 0) {
      if (jobs.length > 0) this.settleJobs(state, jobs)
      if (draws || call) this.done(live, target, call, [], job ? pictures : [])
      return
    }
    const ids = draws ? jobIdsOf(text) : []
    for (const id of ids) {
      this.trackJob(state, id, target, drawingServer(entry))
    }
    const linked = entry.content.flatMap((part) =>
      part.type === 'ref' && part.ref.kind === 'link' ? [part.ref.uri] : [],
    )
    const found = namedPictures([text, ...linked].join('\n'))
    if (live.replaying && !draws) return
    // A call that only might draw is taken by its word for an address that ends like a picture's.
    const urls = draws ? found.urls : call ? found.urls.filter(pictureAddress) : []
    const polledIds = new Set(ids)
    const jobsToSettle = jobs.filter((item) => !polledIds.has(item.id))
    if (found.files.length === 0 && urls.length === 0) {
      if (jobsToSettle.length > 0) this.settleJobs(state, jobsToSettle)
      if (!draws || this.stillDrawing(live, state, target)) return
      if (this.hasTargetPictures(live, target)) this.finishTarget(live, target)
      else this.settle(live, target, { state: 'left' })
      return
    }
    const since = state.startedAt.get(target) ?? (draws ? null : this.host.now())
    state.reading.set(target, (state.reading.get(target) ?? 0) + 1)
    void this.read(live, found.files, urls, since)
      .then(({ files, failed }) => {
        this.closeReading(state, target)
        if (!this.host.current(live)) return
        if (files.length > 0) {
          if (jobs.length > 0) this.settleJobs(state, jobs)
          this.done(live, target, call, files, [], draws || call !== null)
          return
        }
        if (jobsToSettle.length > 0) this.settleJobs(state, jobsToSettle)
        if (!draws || this.stillDrawing(live, state, target)) return
        if (this.hasTargetPictures(live, target)) {
          this.finishTarget(live, target)
        } else {
          this.settle(
            live,
            target,
            failed ? { state: 'failed', reason: t('session.drawing.download') } : { state: 'left' },
          )
        }
      })
      .catch((error: unknown) => {
        this.closeReading(state, target)
        if (jobsToSettle.length > 0) this.settleJobs(state, jobsToSettle)
        this.host.log('warn', `Could not read a tool's pictures: ${(error as Error).message}`)
      })
  }

  private closeReading(state: Following, id: string): void {
    const left = (state.reading.get(id) ?? 1) - 1
    if (left > 0) state.reading.set(id, left)
    else state.reading.delete(id)
  }

  private async read(
    live: Live,
    named: readonly string[],
    urls: readonly string[],
    since: number | null,
  ): Promise<{ files: string[]; failed: boolean }> {
    const root = this.host.folder(live)
    const seen = new Set<string>()
    const files: string[] = []
    for (const written of named) {
      if (files.length >= MAX_DRAWN) break
      const file = this.resolved(root, written)
      if (file === null || seen.has(file)) continue
      seen.add(file)
      if (await isNewPicture(file, since)) files.push(file)
    }
    // A tool that saved its pictures gives their addresses for reference only.
    if (files.length > 0 || urls.length === 0) return { files, failed: false }
    const net = this.host.deps().drawings?.net
    const dir = this.folderOf(live.id)
    if (!net || dir === null) return { files, failed: true }
    const got = await Promise.all(
      urls.slice(0, MAX_DRAWN).map((url) =>
        this.download(net, dir, url, live.replaying).catch((error: unknown) => {
          this.host.log('info', `Could not download a picture: ${(error as Error).message}`)
          return null
        }),
      ),
    )
    const kept = got.filter((file) => file !== null)
    return { files: kept, failed: kept.length === 0 && urls.some(pictureAddress) }
  }

  /** The picture at a web address, in the session's folder; null when it holds none. */
  private async download(
    net: DrawingsNet,
    dir: string,
    url: string,
    onlyKept: boolean,
  ): Promise<string | null> {
    const stem = `image-${createHash('sha256').update(url).digest('hex').slice(0, 16)}`
    const kept = (await readdir(dir).catch(() => [])).find(
      (name) => name.startsWith(`${stem}.`) && !name.endsWith('.part'),
    )
    if (kept !== undefined) return path.join(dir, kept)
    if (onlyKept) return null
    const bytes = await this.fetched(net, url)
    const type = bytes && imageType(bytes)
    const extension = type ? EXTENSIONS[type] : undefined
    if (!bytes || extension === undefined) return null
    const file = path.join(dir, `${stem}.${extension}`)
    const partial = path.join(dir, `${stem}.${randomBytes(4).toString('hex')}.part`)
    await mkdir(dir, { recursive: true })
    try {
      await writeFile(partial, bytes)
      await rename(partial, file)
    } catch (error) {
      await rm(partial, { force: true }).catch(() => {})
      throw error
    }
    return file
  }

  /**
   * What an address answers with. This computer is reached only where the tool named it itself, as
   * an image server run here does; a public address cannot lead to it, nor either to the network.
   */
  private async fetched(net: DrawingsNet, address: string): Promise<Buffer | null> {
    const signal = AbortSignal.timeout(DOWNLOAD_MS)
    let url = URL.parse(address)
    const local = url !== null && isLoopbackHostLike(url.hostname)
    for (let hop = 0; url !== null && hop <= MAX_REDIRECTS; hop++) {
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
      if (url.username !== '' || url.password !== '') return null
      if (isLoopbackHostLike(url.hostname) !== local) return null
      const answer = await (local ? net.local : net.public)({
        url,
        headers: { 'user-agent': 'Kettu', accept: 'image/*', 'accept-encoding': 'identity' },
        maxBytes: CARRIED_MEDIA_BYTES,
        signal,
      })
      if (REDIRECTS.has(answer.status)) {
        const next = answer.headers.location
        url = next ? URL.parse(next, url.href) : null
        continue
      }
      return answer.status >= 200 && answer.status < 300 ? answer.body : null
    }
    return null
  }

  private resolved(root: string, written: string): string | null {
    const { platform } = this
    const homeDir = this.host.deps().drawings?.homeDir
    const windows = platform === 'win32'
    const paths = windows ? path.win32 : path.posix
    let file = written
    if (/^file:/i.test(written)) {
      try {
        file = fileURLToPath(written, { windows })
      } catch {
        return null
      }
    }
    if (/^~[\\/]/.test(file)) return homeDir ? paths.join(homeDir, file.slice(2)) : null
    // A share on another computer is not looked at for a tool's word.
    if (windows && /^[\\/]{2}/.test(file)) return null
    if (isAbsolutePath(file, platform)) return paths.normalize(file)
    if (windows && /^(?:[\\/]|[a-z]:)/i.test(file)) return null
    return paths.resolve(root, file)
  }

  private done(
    live: Live,
    id: string,
    call: DrawingCall | null,
    files: readonly string[],
    pictures: Refs,
    draws = true,
  ): void {
    const entry = live.thread.byId[id]
    if (entry?.kind !== 'tool') return
    const state = this.stateOf(live)
    const known = new Set(entry.locations.map((location) => location.path))
    const added = files.filter((file) => !known.has(file)).map((file) => ({ path: file }))
    const addedPictures = distinctPictures(picturesOf(entry), pictures)
    const waiting = this.stillDrawing(live, state, id)
    const startedAt = state.startedAt.get(id)
    const was = entry.drawing
    const drawing: ToolDrawing = {
      ...(was ?? call?.facts),
      state: waiting ? 'drawing' : 'done',
      ...(!waiting && was?.state !== 'done' && startedAt !== undefined
        ? { ms: Math.max(0, this.host.now() - startedAt) }
        : {}),
    }
    delete drawing.reason
    const drawingChanged = draws && JSON.stringify(drawing) !== JSON.stringify(entry.drawing)
    if (added.length === 0 && addedPictures.length === 0 && !drawingChanged) return
    this.update(live, {
      op: 'entry.update',
      id,
      changes: {
        ...(added.length > 0 ? { locations: [...entry.locations, ...added] } : {}),
        ...(addedPictures.length > 0 ? { content: [...entry.content, ...addedPictures] } : {}),
        ...(drawingChanged ? { drawing } : {}),
      },
    })
  }

  private finishTarget(live: Live, id: string): void {
    const entry = live.thread.byId[id]
    if (entry?.kind !== 'tool' || !entry.drawing || entry.drawing.state === 'done') return
    const startedAt = this.stateOf(live).startedAt.get(id)
    const drawing: ToolDrawing = {
      ...entry.drawing,
      state: 'done',
      ...(startedAt !== undefined ? { ms: Math.max(0, this.host.now() - startedAt) } : {}),
    }
    delete drawing.reason
    this.update(live, { op: 'entry.update', id, changes: { drawing } })
  }

  private hasTargetPictures(live: Live, id: string): boolean {
    const entry = live.thread.byId[id]
    return entry?.kind === 'tool' && hasPictures(entry)
  }

  private trackJob(state: Following, id: string, entryId: string, server: string | null): void {
    if (state.jobs.has(id)) return
    state.jobs.set(id, { id, entryId, server })
    let pending = state.pendingJobs.get(entryId)
    if (!pending) {
      pending = new Set()
      state.pendingJobs.set(entryId, pending)
    }
    pending.add(id)
  }

  private settleJobs(state: Following, jobs: readonly Job[]): void {
    for (const job of jobs) {
      const pending = state.pendingJobs.get(job.entryId)
      if (!pending) continue
      pending.delete(job.id)
      if (pending.size === 0) state.pendingJobs.delete(job.entryId)
    }
  }

  private stillDrawing(live: Live, state: Following, id: string): boolean {
    return (
      state.reading.has(id) || (live.turn !== null && (state.pendingJobs.get(id)?.size ?? 0) > 0)
    )
  }

  private settle(live: Live, id: string, end: Pick<ToolDrawing, 'state' | 'reason'>): void {
    const entry = live.thread.byId[id]
    if (entry?.kind !== 'tool' || !entry.drawing || entry.drawing.state === 'done') return
    const startedAt = this.stateOf(live).startedAt.get(id)
    const ms = startedAt === undefined ? {} : { ms: Math.max(0, this.host.now() - startedAt) }
    this.update(live, this.changed(entry, { ...end, ...ms }))
  }

  /** A picture asked for again, as in the turn after, is being made again. */
  private reopen(live: Live, id: string): void {
    const entry = live.thread.byId[id]
    if (entry?.kind !== 'tool' || entry.drawing?.state !== 'left' || live.replaying) return
    this.update(live, this.changed(entry, { state: 'drawing' }))
  }

  private changed(entry: ToolEntry, changes: Partial<ToolDrawing>): Patch {
    const drawing = { ...entry.drawing, ...changes } as ToolDrawing
    return { op: 'entry.update', id: entry.id, changes: { drawing } }
  }

  private jobsOf(state: Following, entry: ToolEntry): Job[] {
    const remaining = new Set(state.jobs.keys())
    const server = drawingServer(entry)
    const matched: Job[] = []
    let entryId: string | null = null
    while (remaining.size > 0) {
      const id = asksFor(entry.rawInput, remaining)
      if (id === null) break
      remaining.delete(id)
      const job = state.jobs.get(id)
      if (!job || job.entryId === entry.id) continue
      if (job.server !== null && server !== null && job.server !== server) continue
      if (entryId !== null && job.entryId !== entryId) continue
      entryId = job.entryId
      matched.push(job)
    }
    return matched
  }

  private stateOf(live: Live): Following {
    let state = this.following.get(live)
    if (state) return state
    state = {
      jobs: new Map(),
      pendingJobs: new Map(),
      startedAt: new Map(),
      ended: new Set(),
      reading: new Map(),
    }
    // The session may have been closed since a call gave its id.
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (entry?.kind !== 'tool' || !isOver(entry)) continue
      if (entry.drawing) {
        state.ended.add(id)
        if (entry.drawing.state === 'done') continue
        const server = drawingServer(entry)
        for (const job of jobIdsOf(textOf(entry))) this.trackJob(state, job, id, server)
      } else if (entry.drawingOf !== undefined) {
        state.ended.add(id)
        const matched = this.jobsOf(state, entry).filter((job) => job.entryId === entry.drawingOf)
        if (matched.length > 0) {
          const polledIds = new Set(picturesOf(entry).length > 0 ? [] : jobIdsOf(textOf(entry)))
          this.settleJobs(
            state,
            matched.filter((job) => !polledIds.has(job.id)),
          )
        }
      }
    }
    this.following.set(live, state)
    return state
  }

  private update(live: Live, patch: Patch): void {
    this.host.emit(live, [patch])
  }

  private folderOf(sessionId: string): string | null {
    const { dir } = this
    return dir !== undefined && SAFE_ID.test(sessionId) ? path.join(dir, sessionId) : null
  }
}

/** Whether `file` is a picture written since `since`, or at any time without it; no link counts. */
async function isNewPicture(file: string, since: number | null): Promise<boolean> {
  let handle
  try {
    // Windows has no O_NOFOLLOW.
    if (!(await lstat(file)).isFile()) return false
    handle = await open(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    )
    const info = await handle.stat()
    if (!info.isFile() || info.size === 0) return false
    if (since !== null && Math.max(info.mtimeMs, info.ctimeMs) < since - TIME_SLACK_MS) return false
    const head = await readBytes(handle, Math.min(info.size, HEAD_BYTES))
    return imageType(head) !== null || isSvg(head)
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => {})
  }
}
