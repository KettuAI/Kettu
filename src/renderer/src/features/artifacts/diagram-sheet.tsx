// A diagram in the viewer: the page drawn under its camera, its pins, what an agent writes and the
// contents card, all in the shell every kind shares. The drawing itself is `viewers/diagram`.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { cubicBezier } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { nodeKey } from '@shared/artifact-change-walk'
import { gatherPins, type PlacedPin } from '@shared/artifact-comment-work'
import { NODES_PER_ANCHOR, type CommentAnchor, type CommentThread } from '@shared/artifact-comments'
import { boundsOf, nodeName, streamOf } from '@shared/diagram/drawing'
import { isPlaced, type Box } from '@shared/diagram/format'
import { viewerCard } from '@renderer/lib/motion'
import { setViewerState, type ViewerMode } from '@renderer/stores/artifact-viewer'
import { PageStage, type AreaDrag } from '@renderer/viewers/diagram/page-stage'
import { useDiagramCamera, type Insets } from '@renderer/viewers/diagram/use-camera'
import { useFollowScroll, type AgentFollow } from './agent-follow-model'
import type { Camera } from './camera'
import { slideClear } from './card-room'
import type { PlaceAsk, SheetWalk } from './change-walk'
import { ClusterPin, CommentPin } from './comment-pin'
import { useCommentSurface } from './comment-surface-context'
import { commentPinState, matchingOpenThread, threadNumbers } from './comment-threads'
import { DiagramCard } from './diagram-card'
import { drawingOf, nodesAnchor, pageIndexOf, type ReadDiagram } from './use-diagram'
import { ViewerDock, ViewerZoom, type DockAsk } from './viewer-dock'
import { ViewerSlot } from './viewer-shell'
import { useShell } from './viewer-shell-context'
import type { BookComments } from './workbook-sheet'
import './document-sheet.css'
import './diagram-sheet.css'

const PIN = 22
const POP_WIDTH = 320
/** The dock lies over the page's foot. */
const DOCK_ROOM = 24
const FLASH_MS = 1_000
const cardEase = cubicBezier(...viewerCard.ease)

function onScreen(box: Box, { x, y, z }: Camera) {
  return { left: box.x * z + x, top: box.y * z + y, width: box.w * z, height: box.h * z }
}

/** Whether two boxes share any of their ground. */
function touch(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/** Where the view goes: a page, and a box on it brought into sight. */
interface Landing {
  page: string
  box: Box | null
  /** The words of a node that is gone, drawn where it stood. */
  gone: string | null
  flash: boolean
  seq: number
}

export function DiagramSheet({
  id,
  read,
  pageId,
  latest,
  mode,
  walk,
  comments,
  ask,
  onAsk,
  asked,
  onAsked,
  focusThread,
  follow = null,
}: {
  id: string
  read: ReadDiagram
  /** The page asked for, by its id; the first when there is none such. */
  pageId: string | null
  latest: boolean
  mode: ViewerMode
  walk: SheetWalk | null
  comments: BookComments
  ask: DockAsk | null
  /** Asks an agent about nodes, or the whole diagram for null. */
  onAsk: (anchor: CommentAnchor | null) => void
  /** A page or a node asked for by a link, a card or the pill, until it is shown. */
  asked: Pick<PlaceAsk, 'seq' | 'page' | 'node' | 'start' | 'flash'> | null
  onAsked: (seq: number) => void
  focusThread: { thread: string; seq: number } | null
  follow?: AgentFollow | null
}) {
  const { t } = useTranslation('artifacts')
  const shell = useShell()
  const surface = useCommentSurface()
  const cards = shell.insets
  const { diagram } = read
  const at = pageIndexOf(diagram, pageId)
  const page = diagram.pages[at]!
  const drawing = drawingOf(page)
  const boxes = useMemo(
    () =>
      new Map(
        [...drawing.lanes, ...drawing.nodes].map(({ node }): [string, Box] => [node.id, node]),
      ),
    [drawing],
  )
  const [stage, setStage] = useState<HTMLElement | null>(null)
  const insets: Insets = { top: 0, bottom: DOCK_ROOM, left: cards.left, right: cards.right }
  const followScroll = useFollowScroll(follow)
  const cancelWalkHome = surface.cancelWalkHome
  const onUserMove = useCallback(() => {
    cancelWalkHome()
    followScroll.moved()
  }, [cancelWalkHome, followScroll])
  const view = useDiagramCamera(stage, page.id, drawing.bounds, insets, onUserMove, shell.open)
  const { camera, size, show } = view
  const setPage = useCallback((next: string) => setViewerState(id, { page: next }), [id])
  const walkHomeRef = useRef({ pageId: page.id, camera })
  useEffect(() => {
    walkHomeRef.current = { pageId: page.id, camera }
  })
  const registerWalkHome = surface.registerWalkHome
  useEffect(() => {
    registerWalkHome({
      capture: () => ({ pageId: walkHomeRef.current.pageId }),
      restore: (snap) => {
        const saved = snap as { pageId: string } | null
        if (!saved) return
        setPage(saved.pageId)
        view.fit()
      },
    })
    return () => registerWalkHome(null)
  }, [registerWalkHome, setPage, view])

  const commenting = mode === 'comment' && latest
  const [chosen, setChosen] = useState<{ page: string; id: string } | null>(null)
  const [draft, setDraft] = useState<{ page: string; ids: string[] } | null>(null)
  const [openThread, setOpenThread] = useState<string | null>(null)
  const [area, setArea] = useState<AreaDrag | null>(null)
  const [landing, setLanding] = useState<Landing | null>(null)
  // The landing whose flash, or the node drawn where it stood, is over.
  const [landed, setLanded] = useState(0)
  const spot = landing?.flash && landing.box && landing.seq !== landed ? landing : null
  const chosenHere = chosen?.page === page.id && boxes.has(chosen.id) ? chosen.id : null
  const draftHere = draft?.page === page.id ? draft : null
  const landingSeq = landing?.seq ?? 0
  const letGo = () => {
    setChosen(null)
    setDraft(null)
    setOpenThread(null)
    setLanded(landingSeq)
  }
  const [modeWas, setModeWas] = useState(mode)
  if (modeWas !== mode) {
    setModeWas(mode)
    setDraft(null)
    setArea(null)
    setChosen(null)
  }

  const goTo = (to: string, box: Box | null, gone: string | null, flash: boolean) =>
    setLanding((was) => ({ page: to, box, gone, flash, seq: (was?.seq ?? 0) + 1 }))
  // Its page first, then its box, once that page is the one drawn; each once.
  const turned = useRef(0)
  const revealed = useRef(0)
  const ready = camera !== null
  useEffect(() => {
    if (!landing) return
    if (turned.current !== landing.seq) {
      turned.current = landing.seq
      setPage(landing.page)
    }
    if (landing.page !== page.id || !ready || revealed.current === landing.seq) return
    revealed.current = landing.seq
    if (landing.box) show(landing.box)
  }, [landing, page.id, ready, show, setPage])
  // A node flashes and is done; one that is gone stays drawn until something else is looked at.
  useEffect(() => {
    if (!spot || spot.gone !== null) return
    const timer = setTimeout(() => setLanded(spot.seq), FLASH_MS)
    return () => clearTimeout(timer)
  }, [spot])

  const boxOf = useCallback(
    (onPage: string, node: string): Box | null => {
      const found = diagram.pages.find((each) => each.id === onPage)
      const placed = found?.nodes.find((each) => each.id === node)
      return placed && isPlaced(placed) ? placed : null
    },
    [diagram],
  )

  // A place asked for by a card, a link or the pill.
  const [askedSeen, setAskedSeen] = useState(0)
  if (asked && askedSeen !== asked.seq) {
    setAskedSeen(asked.seq)
    const to = asked.start ? diagram.pages[0]!.id : asked.page
    if (to !== undefined && diagram.pages.some((each) => each.id === to)) {
      const box = asked.node === undefined ? null : boxOf(to, asked.node)
      const was =
        !box && asked.node !== undefined && walk?.changes.kind === 'nodes'
          ? walk.changes.nodes.find((n) => n.page === to && n.id === asked.node)
          : undefined
      setDraft(null)
      setOpenThread(null)
      goTo(to, box ?? was?.box ?? null, was?.box ? was.name : null, asked.flash || !!was)
    }
  }
  useEffect(() => {
    if (askedSeen !== 0) onAsked(askedSeen)
  }, [askedSeen, onAsked])

  // Pins: the threads matching the active tab (open or resolved) on the page shown.
  const openThreads = useMemo(() => {
    const all = comments.threads ?? []
    const numbers = threadNumbers(all)
    return all
      .filter((thread) => thread.resolvedAt === null && thread.anchor.nodes)
      .map((thread) => ({
        thread,
        n: numbers.get(thread.id) ?? 0,
        page: thread.anchor.nodes!.page,
        ids: thread.anchor.nodes!.ids,
      }))
  }, [comments.threads])
  const threads = useMemo(() => {
    const all = comments.threads ?? []
    const numbers = threadNumbers(all)
    return all
      .filter(
        (thread) =>
          (surface.showResolved ? thread.resolvedAt !== null : thread.resolvedAt === null) &&
          thread.anchor.nodes,
      )
      .map((thread) => ({
        thread,
        n: numbers.get(thread.id) ?? 0,
        page: thread.anchor.nodes!.page,
        ids: thread.anchor.nodes!.ids,
      }))
  }, [comments.threads, surface.showResolved])
  const boundsOfIds = (ids: readonly string[]): Box | null => {
    const found = ids.flatMap((each) => boxes.get(each) ?? [])
    return found.length > 0 ? boundsOf(found) : null
  }
  const pins =
    comments.shown && latest
      ? threads.flatMap((each) => {
          const box = each.page === page.id ? boundsOfIds(each.ids) : null
          return box ? [{ ...each, box }] : []
        })
      : []
  const openPin = pins.find(({ thread }) => thread.id === openThread) ?? null
  const [keptOpenBox, setKeptOpenBox] = useState<{ id: string; box: Box } | null>(null)
  if (
    openPin &&
    (!keptOpenBox ||
      keptOpenBox.id !== openPin.thread.id ||
      keptOpenBox.box.x !== openPin.box.x ||
      keptOpenBox.box.y !== openPin.box.y ||
      keptOpenBox.box.w !== openPin.box.w ||
      keptOpenBox.box.h !== openPin.box.h)
  ) {
    setKeptOpenBox({ id: openPin.thread.id, box: openPin.box })
  }
  // Keep an open thread popover anchored while toggling Before/After even if its node moved/vanished.
  const open =
    openPin ??
    (openThread
      ? (() => {
          const entry = threads.find(({ thread }) => thread.id === openThread)
          if (!entry) return null
          const fallbackBox =
            keptOpenBox?.id === entry.thread.id
              ? keptOpenBox.box
              : {
                  x: drawing.bounds.x + drawing.bounds.w / 2 - 40,
                  y: drawing.bounds.y + drawing.bounds.h / 2 - 20,
                  w: 80,
                  h: 40,
                }
          return { ...entry, box: fallbackBox }
        })()
      : null)

  // A thread chosen in the comments card: its page, its nodes in sight, and the thread open.
  const [focusSeen, setFocusSeen] = useState(focusThread?.seq ?? 0)
  if (focusThread && focusSeen !== focusThread.seq) {
    setFocusSeen(focusThread.seq)
    const found = threads.find(({ thread }) => thread.id === focusThread.thread)
    const all = found?.ids.flatMap((each) => boxOf(found.page, each) ?? []) ?? []
    if (found) {
      setDraft(null)
      setOpenThread(found.thread.id)
      if (all.length > 0) goTo(found.page, boundsOf(all), null, false)
    }
  }

  const pin = (ids: readonly string[]) => {
    if (ids.length === 0) return
    const kept = ids.slice(0, NODES_PER_ANCHOR)
    const existing = matchingOpenThread(
      comments.threads ?? [],
      nodesAnchor(read, at, kept),
      openThread,
    )
    setLanded(landing?.seq ?? 0)
    setOpenThread(existing?.id ?? null)
    setDraft(existing ? null : { page: page.id, ids: kept })
  }
  const pinArea = (drag: AreaDrag) => {
    setArea(null)
    if (!camera) return
    const marked: Box = {
      x: (drag.x - camera.x) / camera.z,
      y: (drag.y - camera.y) / camera.z,
      w: drag.width / camera.z,
      h: drag.height / camera.z,
    }
    pin(drawing.nodes.filter(({ node }) => touch(node, marked)).map(({ node }) => node.id))
  }

  // Esc lets go of the comment being written, the thread open and the node chosen, in that order,
  // before the viewer's own.
  const holding = !!draft || !!openThread || !!chosen || !!spot
  useEffect(() => {
    if (!holding) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      event.stopPropagation()
      if (draft) setDraft(null)
      else if (openThread) setOpenThread(null)
      else {
        setChosen(null)
        setDraft(null)
        setOpenThread(null)
        setLanded(landingSeq)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [holding, draft, openThread, landingSeq])

  // Follow: the node the agent writes, boxed with its flag, or told of when it is out of sight.
  const place = follow?.writing.place
  const writes = place?.kind === 'node' ? place : null
  const writesPage = writes?.page ?? null
  const writesNode = writes?.id ?? null
  const agentBox = writesPage === page.id && writesNode ? (boxes.get(writesNode) ?? null) : null
  const agentName = writes
    ? diagram.pages.find((p) => p.id === writes.page)?.nodes.find((n) => n.id === writes.id)
    : undefined
  const agentLabel = agentName ? nodeName(agentName, 40) : null
  const onSight = follow?.onSight
  const sight = (() => {
    if (!writesPage || !writesNode || !agentLabel) return null
    if (writesPage !== page.id) return 'away'
    if (!agentBox || !camera || !size) return null
    const { left, top, width, height } = onScreen(agentBox, camera)
    if (top + height < 0) return 'above'
    if (top > size.height || left + width < 0 || left > size.width) return 'below'
    return 'in'
  })()
  useEffect(() => onSight?.(sight, agentLabel), [onSight, sight, agentLabel])
  const revealSeq = follow?.reveal ?? ''
  const markRevealed = followScroll.revealed
  const revealNow = useRef(() => {})
  useEffect(() => {
    revealNow.current = () => {
      const box = writesPage && writesNode ? boxOf(writesPage, writesNode) : null
      if (!box || !writesPage) return
      markRevealed()
      goTo(writesPage, box, null, false)
    }
  })
  useEffect(() => {
    if (revealSeq) revealNow.current()
  }, [revealSeq])

  // What the contents card says of each node.
  const changed = useMemo(
    () =>
      new Map(
        walk?.changes.kind === 'nodes'
          ? walk.changes.nodes
              .filter((n) => n.change !== 'removed')
              .map((n): [string, number] => {
                const key = nodeKey(n.page, n.id)
                return [key, walk.marks.get(key) ?? walk.to]
              })
          : [],
      ),
    [walk],
  )
  const commented = useMemo(() => {
    const out = new Map<string, number>()
    for (const each of openThreads) {
      for (const node of each.ids) {
        const key = nodeKey(each.page, node)
        out.set(key, (out.get(key) ?? 0) + 1)
      }
      // One on several nodes of a page is still one of the page's.
      out.set(each.page, (out.get(each.page) ?? 0) + 1)
    }
    return out
  }, [openThreads])

  const lane = chosenHere !== null && drawing.lanes.some(({ node }) => node.id === chosenHere)
  const stream = useMemo(
    () =>
      chosenHere !== null && !lane
        ? streamOf(
            page,
            chosenHere,
            drawing.edges.map((edge) => edge.key),
          )
        : null,
    [chosenHere, lane, page, drawing],
  )
  // By its words, since a new set would draw the whole page again as the view moves.
  const picked = (open?.ids ?? draftHere?.ids ?? (chosenHere === null ? [] : [chosenHere])).join(
    '/',
  )
  const selected = useMemo(() => new Set(picked ? picked.split('/') : []), [picked])

  /** Beside the pin (right -> left -> below -> above), avoiding covering the node or cards. */
  const popAt = (box: Box) => {
    if (!camera || !size) return {}
    const { left, top, width: bw, height: bh } = onScreen(box, camera)
    const width = Math.min(POP_WIDTH, size.width - 32)
    const minL = insets.left + 8
    const maxL = Math.max(minL, size.width - insets.right - width - 8)
    const pinRight = left + bw + 26
    if (pinRight <= maxL) {
      return {
        left: Math.round(pinRight),
        top: Math.round(Math.max(8, Math.min(top - 6, size.height - 220))),
      }
    }
    const leftSide = left - width - 10
    if (leftSide >= minL) {
      return {
        left: Math.round(leftSide),
        top: Math.round(Math.max(8, Math.min(top - 6, size.height - 220))),
      }
    }
    const x = Math.round(Math.max(minL, Math.min(left, maxL)))
    const below = top + bh + 8
    return below < size.height * 0.62 || top < size.height * 0.4
      ? { left: x, top: Math.round(Math.max(8, Math.min(below, size.height - 180))) }
      : { left: x, bottom: Math.round(Math.max(56, size.height - top + 8)) }
  }
  const draftBox = draftHere ? boundsOfIds(draftHere.ids) : null

  // The right card, as it opens or once something under it is picked, moves the page only where it
  // covers what is picked: sideways, just far enough, at the same zoom. A comment that is sent opens
  // its card before its thread. Closing the card moves nothing, and neither does the left one.
  const pickedBox = useRef<Box | null>(null)
  useEffect(() => {
    pickedBox.current = picked ? boundsOfIds(picked.split('/')) : null
  })
  const over = useRef({ camera, size, insets })
  useEffect(() => {
    over.current = { camera, size, insets }
  })
  const card = shell.cards.right
  const { slide } = view
  useEffect(() => {
    const box = pickedBox.current
    const { camera: from, size: room, insets: taken } = over.current
    if (!card || !box || !from || !room || taken.right === 0) return
    const by = slideClear(
      { x: box.x, y: box.y, width: box.w, height: box.h },
      from,
      {
        x: room.width - taken.right,
        y: 0,
        width: taken.right,
        height: card.offsetTop + card.offsetHeight,
      },
      taken.left,
    )
    if (by > 0) slide(-by, viewerCard.duration * 1000, cardEase)
  }, [card, picked, slide])
  const zoom = camera?.z ?? 1

  return (
    <>
      <PageStage
        stageRef={setStage}
        drawing={drawing}
        view={view}
        label={page.name}
        pageKey={page.id}
        stream={commenting ? null : stream}
        selected={selected}
        onNode={(node) => {
          if (commenting) return pin([node])
          setLanded(landing?.seq ?? 0)
          setOpenThread(null)
          setChosen(chosenHere === node ? null : { page: page.id, id: node })
        }}
        onGround={letGo}
        area={commenting ? { onMove: setArea, onEnd: pinArea } : null}
      >
        {camera && (
          <>
            {spot?.box && spot.page === page.id && (
              <span
                key={spot.seq}
                className={spot.gone === null ? 'k-dgm-flash' : 'k-dgm-gone'}
                style={onScreen(spot.box, camera)}
              >
                {spot.gone}
              </span>
            )}
            {agentBox && follow && (
              <>
                <span
                  className="k-agf-box"
                  data-idle={!follow.writing.live || undefined}
                  style={onScreen(agentBox, camera)}
                />
                <span
                  className="k-agf-flag"
                  data-idle={!follow.writing.live || undefined}
                  style={{
                    left: onScreen(agentBox, camera).left - 1,
                    top: onScreen(agentBox, camera).top - 22,
                  }}
                >
                  <span aria-hidden className="k-agf-mark">
                    {follow.mark}
                  </span>
                  {follow.name}
                </span>
              </>
            )}
            {area && (
              <span
                className="k-dgm-area"
                style={{ left: area.x, top: area.y, width: area.width, height: area.height }}
              />
            )}
            {(() => {
              const placed: PlacedPin<{
                thread: CommentThread
                n: number
                box: Box
                worldX: number
                worldY: number
              }>[] = pins.map((entry, i) => {
                const { thread, n, box } = entry
                // Threads on the same nodes stand beside each other in world units so zooming out gathers them.
                const before = pins
                  .slice(0, i)
                  .filter((p) => p.box.x + p.box.w === box.x + box.w && p.box.y === box.y).length
                const worldX = box.x + box.w - before * 26
                const worldY = box.y
                return {
                  id: thread.id,
                  x: worldX * camera.z + camera.x,
                  y: worldY * camera.z + camera.y,
                  pinned: openThread === thread.id,
                  data: { thread, n, box, worldX, worldY },
                }
              })
              const gathered = gatherPins(placed, 19)
              const dropOnNode = async (
                thread: CommentThread,
                clientX: number,
                clientY: number,
              ): Promise<boolean> => {
                const rect = stage?.getBoundingClientRect()
                if (!rect) return false
                const wx = (clientX - rect.left - camera.x) / camera.z
                const wy = (clientY - rect.top - camera.y) / camera.z
                const hit =
                  drawing.nodes.find(
                    ({ node }) =>
                      wx >= node.x &&
                      wx <= node.x + node.w &&
                      wy >= node.y &&
                      wy <= node.y + node.h,
                  ) ??
                  drawing.lanes.find(
                    ({ node }) =>
                      wx >= node.x &&
                      wx <= node.x + node.w &&
                      wy >= node.y &&
                      wy <= node.y + node.h,
                  )
                if (!hit) {
                  surface.warnNowhereToPin()
                  return false
                }
                return surface.repin(thread.id, nodesAnchor(read, at, [hit.node.id]))
              }
              return gathered.map((item) => {
                if (item.kind === 'group') {
                  return (
                    <ClusterPin
                      key={item.id}
                      count={item.pins.length}
                      style={{ left: item.x - 3, top: item.y - PIN + 2 }}
                      onClick={() => {
                        const xs = item.pins.map((p) => p.data.worldX)
                        const ys = item.pins.map((p) => p.data.worldY)
                        const bw = Math.max(...xs) - Math.min(...xs)
                        const bh = Math.max(...ys) - Math.min(...ys)
                        const targetZ = Math.min(1.5, Math.max(camera.z * 1.8, 0.9))
                        if (Math.max(bw, bh) * targetZ < 24 && camera.z >= 1.25) {
                          setDraft(null)
                          setOpenThread(item.pins[0]!.data.thread.id)
                          return
                        }
                        const clusterBox = boundsOf(item.pins.map((p) => p.data.box))
                        if (camera.z < 1.5) view.zoomTo(targetZ)
                        show(clusterBox)
                      }}
                    />
                  )
                }
                const { thread, n } = item.pin.data
                const active = openThread === thread.id
                return (
                  <CommentPin
                    key={thread.id}
                    thread={thread}
                    n={n}
                    state={commentPinState(thread, surface.activeThreadIds)}
                    held={surface.heldIds.has(thread.id)}
                    active={active}
                    hovered={surface.hoveredThreadId === thread.id}
                    draggable={surface.canRepin && latest}
                    style={{ left: item.pin.x - 3, top: item.pin.y - PIN + 2 }}
                    onOpen={() => {
                      setDraft(null)
                      setOpenThread(active ? null : thread.id)
                    }}
                    onHover={(on) => surface.onHoverThread(on ? thread.id : null)}
                    onDragDrop={(cx, cy) => dropOnNode(thread, cx, cy)}
                  />
                )
              })
            })()}
          </>
        )}
      </PageStage>
      {open && (
        <div className="ads-pop k-dgm-pop" style={popAt(open.box)}>
          {comments.thread(
            open.thread,
            open.n,
            () => setOpenThread(null),
            () => {
              setOpenThread(null)
              setDraft({ page: page.id, ids: open.ids.filter((each) => boxes.has(each)) })
            },
          )}
        </div>
      )}
      {draftHere && draftBox && (
        <div key={draftHere.ids.join('/')} className="ads-pop k-dgm-pop" style={popAt(draftBox)}>
          {comments.draft(nodesAnchor(read, at, draftHere.ids), () => setDraft(null))}
        </div>
      )}
      <ViewerSlot slot="left">
        <DiagramCard
          artifactId={id}
          diagram={diagram}
          page={page.id}
          node={chosenHere}
          changed={changed}
          marking={walk?.marking ?? false}
          comments={commented}
          writing={
            follow?.writing.live && writesPage && writesNode
              ? { key: nodeKey(writesPage, writesNode), mark: follow.mark }
              : null
          }
          onPage={(next) => {
            letGo()
            setPage(next)
          }}
          onNode={(on, node) => {
            letGo()
            if (!commenting) setChosen({ page: on, id: node })
            goTo(on, boxOf(on, node), null, true)
          }}
        />
      </ViewerSlot>
      <ViewerDock
        tools={[]}
        ask={
          ask && {
            ...ask,
            onAsk: () => onAsk(chosenHere ? nodesAnchor(read, at, [chosenHere]) : null),
          }
        }
      />
      <ViewerZoom
        label={t('canvas.zoom', { percent: Math.round(zoom * 100) })}
        name={t('tools.zoom')}
        onStep={view.zoomStep}
        items={[
          { label: t('canvas.fitAll'), onSelect: view.fit },
          ...[0.5, 1, 2].map((z, i) => ({
            label: t('canvas.zoom', { percent: z * 100 }),
            divider: i === 0,
            checked: Math.round(zoom * 100) === z * 100,
            onSelect: () => view.zoomTo(z),
          })),
        ]}
      />
    </>
  )
}
