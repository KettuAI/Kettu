// What the share panel shows and does. Who can open a page is always what the service confirmed: a
// change shows as under way until its answer, and one without an answer as the widest it may be.

import { useEffect, useRef, useState } from 'react'
import {
  CLOUDFLARE_FREE_WORKERS,
  DEFAULT_SHARE_ACCESS,
  generateRandomAccessCode,
  normalizeAccessCode,
  parseAccessCode,
  shownAccess,
  widestAccess,
  type ShareAccess,
  type SharingFailure,
  type SharingResult,
  type SharingTarget,
} from '@shared/sharing'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { isWeb } from '@renderer/lib/platform'
import { readJson, writeJson } from '@renderer/lib/storage'
import { signIn, useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { canChange } from '@renderer/stores/sharing'
import { openSettings } from '@renderer/stores/view'
import { NotSavedError, savedVersion } from './saved-version'

/** The note shown before the first publish, once per device. */
const NOTICE_KEY = 'sharing.firstPublishSeen'

export interface ShareProps {
  id: string
  /** The version the viewer shows, which Publish takes. */
  shown: number
  /** The latest version, which Update offers when it is newer than the published one. */
  head: number
  /** A canvas, whose changes its host holds a while before they become a version. */
  canvas: boolean
  /** `shown` is the latest version, not an earlier one picked in the history. */
  latest: boolean
}

/** What is on its way to the service. */
export type Doing =
  | { kind: 'publish' }
  | { kind: 'update' }
  | { kind: 'access'; to: ShareAccess }
  | { kind: 'code' }
  | { kind: 'stop' }

type Failed = Extract<SharingResult, { failed: string }>

export type ShareFailure =
  | (Failed & { doing: Doing })
  /** Nothing was published, since the latest changes could not be saved first. */
  | { failed: 'unsaved'; message: string }

/** Failures that leave open whether the change was made, unless the host says it was not. */
const UNANSWERED: readonly SharingFailure[] = ['network', 'unavailable', 'failed']

/** A failed change to a published page after which nobody can say how the page stands. */
function isUnsure(failure: ShareFailure | null): boolean {
  if (!failure || failure.failed === 'unsaved' || failure.unchanged) return false
  const { kind } = failure.doing
  if (kind === 'publish' || kind === 'update') return false
  return UNANSWERED.includes(failure.failed)
}

export function useShare(
  { id, shown, head, canvas, latest }: ShareProps,
  open: boolean,
  /** Something failed while the panel was closed, which the user should not miss. */
  onMissed: () => void,
) {
  const { sharing, hostId } = useHostScope()
  const status = sharing.useSharingStore((s) => s.status)
  const cloudOff = useCloudOffHere()
  const signingIn = useAccountStore((s) => s.status?.state === 'signing-in')
  const cloudflare = status?.cloudflare ?? null
  const signedIn = status?.kettu.account != null
  const page = status?.published.find((entry) => entry.id === id) ?? null
  const unanswered = page ? undefined : status?.unanswered?.find((entry) => entry.id === id)
  /** The first publish got no answer: the page may be online, and only a check can say. */
  const pending = unanswered && !unanswered.unmatched ? unanswered : null

  const [chosen, setChosen] = useState<SharingTarget>('kettu')
  // Without a Cloudflare account there is no choice: pages go to Kettu. With Kettu's cloud off,
  // they go only to the user's own Cloudflare account.
  const target: SharingTarget =
    page?.target ?? (pending ? 'kettu' : cloudOff ? 'cloudflare' : cloudflare ? chosen : 'kettu')
  const [wanted, setWanted] = useState<ShareAccess>(DEFAULT_SHARE_ACCESS)
  /** The code as typed: for a page to publish, or over the one a page has. */
  const [draft, setDraft] = useState<string | null>(null)
  const [doing, setDoing] = useState<Doing | null>(null)
  const [checking, setChecking] = useState(false)
  const [failure, setFailure] = useState<ShareFailure | null>(null)
  /** Just stopped here, and whether the page had a code. */
  const [stopped, setStopped] = useState<{ code: boolean } | null>(null)
  /** A check just said that the publish without an answer made no page. */
  const [notMade, setNotMade] = useState(false)
  const [asking, setAsking] = useState(false)
  const [noteSeen, setNoteSeen] = useState(() => readJson<boolean>(NOTICE_KEY, false) === true)
  const [wasPending, setWasPending] = useState(pending !== null)
  if (wasPending !== (pending !== null)) {
    setWasPending(pending !== null)
    // What a publish said of itself before no longer holds.
    if (!pending) setFailure(null)
    setNotMade(!pending && !page && !unanswered)
  }
  const again = useRef<(() => void) | null>(null)
  const seen = useRef({ open, onMissed })
  useEffect(() => {
    seen.current = { open, onMissed }
  })

  // With Kettu's cloud off, a page on Kettu can only be stopped on kettu.sh.
  const canManage =
    status !== null &&
    page !== null &&
    canChange(page, status) &&
    !(cloudOff && page.target === 'kettu')

  const unsure = page !== null && (page.unconfirmed !== undefined || isUnsure(failure))
  const asked =
    isUnsure(failure) && failure && failure.failed !== 'unsaved' && failure.doing.kind === 'access'
      ? failure.doing.to
      : 'private'
  const access: ShareAccess = page
    ? widestAccess(shownAccess(page), asked)
    : (pending?.access ?? wanted)

  const code = page
    ? access === 'code'
      ? page.code
      : null
    : wanted === 'code' && !pending
      ? draft
      : null
  const typed = draft ?? page?.code ?? ''
  const codeInvalid =
    !pending && access === 'code' && draft !== null && parseAccessCode(draft) === null
  const codeDirty = page?.code != null && draft !== null && normalizeAccessCode(draft) !== page.code

  const storage = status?.kettu.storage ?? null
  const full =
    page === null &&
    !pending &&
    target === 'kettu' &&
    signedIn &&
    storage &&
    storage.used >= storage.limit
      ? storage
      : null

  /** Asks the service how the pages stand, which settles a change without an answer. */
  const settle = (result: SharingResult): void => {
    if ('status' in result) setFailure((now) => (isUnsure(now) ? null : now))
  }
  const check = (): void => {
    setChecking(true)
    void sharing
      .refresh()
      .then(settle)
      .finally(() => setChecking(false))
  }

  // How the service has the pages and the storage now, each time the panel opens.
  const hasPage = page !== null
  useEffect(() => {
    if (open && (hasPage || (signedIn && !cloudOff))) void sharing.refresh().then(settle)
  }, [open, hasPage, signedIn, cloudOff, sharing])

  const fail = (next: ShareFailure): void => {
    setFailure(next)
    if (!seen.current.open) seen.current.onMissed()
  }

  const run = (next: Doing, action: () => Promise<SharingResult>, done?: () => void): void => {
    if (doing) return
    again.current = () => run(next, action, done)
    setDoing(next)
    setFailure(null)
    setStopped(null)
    setNotMade(false)
    void action()
      .then((result) => {
        if ('failed' in result) fail({ ...result, doing: next })
        else done?.()
      })
      .catch((error: unknown) => {
        if (!(error instanceof NotSavedError)) throw error
        fail({ failed: 'unsaved', message: error.message })
      })
      .finally(() => setDoing(null))
  }

  const publish = (): void => {
    if (codeInvalid || full || pending) return
    if (!noteSeen) {
      writeJson(NOTICE_KEY, true)
      setNoteSeen(true)
    }
    const own = target === 'kettu' && wanted === 'code' ? parseAccessCode(draft) : null
    run(
      { kind: 'publish' },
      async () =>
        sharing.publish(
          id,
          await savedVersion({ id, version: shown, canvas, latest }),
          target,
          // Cloudflare has no levels: whoever has a Worker's address opens it.
          target === 'kettu' ? wanted : 'public',
          own,
        ),
      () => setDraft(null),
    )
  }

  const update = (): void =>
    run({ kind: 'update' }, async () =>
      sharing.update(id, await savedVersion({ id, version: head, canvas, latest: true })),
    )

  const setAccess = (next: ShareAccess): void => {
    if (!page) {
      setWanted(next)
      setDraft(next === 'code' ? (draft ?? generateRandomAccessCode()) : null)
      setFailure(null)
      setStopped(null)
      setNotMade(false)
      return
    }
    setDraft(null)
    run({ kind: 'access', to: next }, () => sharing.setAccess(id, next))
  }

  const saveCode = (): void => {
    const next = parseAccessCode(draft)
    if (!codeDirty || next === null) return
    run(
      { kind: 'code' },
      () => sharing.setCode(id, next),
      () => setDraft(null),
    )
  }

  const newCode = (): void => {
    if (!page) {
      setDraft(generateRandomAccessCode())
      return
    }
    setDraft(null)
    run({ kind: 'code' }, () => sharing.newCode(id))
  }

  const stop = (): void => {
    const had = { code: page ? page.code !== null : pending?.access === 'code' }
    run(
      { kind: 'stop' },
      () => sharing.unpublish(id),
      () => {
        setStopped(had)
        setWanted(DEFAULT_SHARE_ACCESS)
        setDraft(null)
        setAsking(false)
      },
    )
  }

  // Changes to a published artifact become a version as the panel opens, so Update offers them.
  const saves = open && latest && canManage
  const saveFirst = (): void => {
    again.current = saveFirst
    setFailure((now) => (now?.failed === 'unsaved' ? null : now))
    savedVersion({ id, version: head, canvas, latest: true }, { quiet: true }).catch(
      (error: Error) => setFailure({ failed: 'unsaved', message: error.message }),
    )
  }
  useEffect(() => {
    if (saves) saveFirst()
    // Once each time the panel opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saves, id])

  const autoOn = status?.auto.enabled === true

  const versionBehind = page !== null && head > page.version
  const diagramsBehind = page !== null && page.diagramsChanged === true

  return {
    loaded: status !== null,
    page,
    pending,
    /** The account's pages were read, and which one the publish without an answer made is open. */
    unmatched: unanswered?.unmatched === true,
    notMade,
    canManage,
    target,
    targets: cloudflare !== null && !cloudOff && page === null,
    chooseTarget: (next: SharingTarget): void => {
      setChosen(next)
      setFailure(null)
    },
    cloudflare,
    cloudOff,
    signedIn,
    access,
    /** The page may be open to more people than `page.access` says. */
    unsure,
    /** The service did not answer when it was last asked, so the page is as it said before that. */
    unreached: status?.kettu.unreached === true && target === 'kettu',
    setAccess,
    code,
    typed,
    type: (value: string): void => {
      setDraft(value)
      setFailure(null)
    },
    resetCode: (): void => setDraft(page ? null : generateRandomAccessCode()),
    codeInvalid,
    codeDirty,
    saveCode,
    newCode,
    full,
    /** Why the artifact is not published on its own. */
    skipped: page ? null : (status?.auto.blocked.find((entry) => entry.id === id)?.reason ?? null),
    follows: autoOn && page?.target === 'kettu',
    versionBehind,
    diagramsBehind,
    behind: versionBehind || diagramsBehind,
    head,
    showsNote: !noteSeen,
    doing,
    checking,
    check,
    failure,
    stopped,
    asking,
    ask: setAsking,
    publish,
    update,
    stop,
    retry: (): void => again.current?.(),
    /** Signing in, which only the desktop app does, for its own host and with its cloud on. */
    signIn: isWeb || cloudOff || hostId !== null ? null : (): void => void signIn(),
    signingIn,
    openLink: (): ReturnType<typeof sharing.openLink> => sharing.openLink(id),
    toSettings: (): void => openSettings('sharing'),
    /** Closing forgets what was typed and said, never a change under way. */
    closed: (): void => {
      setFailure((now) => (isUnsure(now) ? now : null))
      setStopped(null)
      setNotMade(false)
      setAsking(false)
      if (page) setDraft(null)
    },
    workers: CLOUDFLARE_FREE_WORKERS,
  }
}

export type Share = ReturnType<typeof useShare>
