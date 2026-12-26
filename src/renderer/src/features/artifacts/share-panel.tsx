// The share panel, the same one before and after publishing: its parts open and close in place, so
// the link always appears where it will stay. One light blue button at most; the rest are outlines.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Copy01Icon, LinkSquare02Icon, RefreshIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import {
  ACCESS_CODE_MAX,
  SHARE_ACCESS,
  type ShareAccess,
  type SharingTarget,
} from '@shared/sharing'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Button } from '@renderer/components/ui/button'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@renderer/components/ui/input-group'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { copyText } from '@renderer/lib/copy-text'
import { longAgo, storageBytes } from '@renderer/lib/format'
import { useHostContext } from '@renderer/lib/host-features'
import { isWeb } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import type { Share } from './use-share'
import './share-panel.css'

/** An address as people read it: without `https://` and the trailing slash. */
function shortAddress(url: string): string {
  return url.replace(/^https?:\/\//, '').replace(/\/$/, '')
}

/** A part of the panel that opens and closes in place; closed, nothing in it can be reached. */
function Part({ open, children }: { open: boolean; children: ReactNode }) {
  // The popover measures itself again when a `data-open` in it changes: once more at the end.
  const [settled, setSettled] = useState(open)
  return (
    <div
      className="k-share-part"
      data-open={open}
      inert={!open}
      onTransitionEnd={(event) => {
        if (event.target === event.currentTarget) setSettled(open)
      }}
    >
      <div data-open={settled}>{children}</div>
    </div>
  )
}

export function SharePanel({ share, onSettings }: { share: Share; onSettings: () => void }) {
  const { t } = useTranslation('artifacts')
  const now = useNow()
  const { page, pending, doing, canManage } = share
  const root = useRef<HTMLDivElement>(null)
  // What a part showed stays in it while it closes.
  const [lastPage, setLastPage] = useState(page)
  if (page && page !== lastPage) setLastPage(page)
  const link = page ?? lastPage

  useKeepFocus(root, share)
  useEscape(share)

  if (!share.loaded) {
    return (
      <div className="k-share-panel" ref={root}>
        <h2 className="k-share-head">{t('share.button')}</h2>
        <p className="k-share-line k-share-wait">
          <Spinner className="size-3.5" />
          {t('share.loading')}
        </p>
      </div>
    )
  }
  const showCode = share.target === 'kettu' && share.access === 'code' && share.code !== null
  const toKettu = share.target === 'kettu'
  const levels = toKettu && (page ? canManage : share.signedIn)
  return (
    <div className="k-share-panel" ref={root}>
      <div className="k-share-head">
        <h2>{t(page ? 'share.publishedTitle' : 'share.button')}</h2>
        {page && (
          <small>
            {t('share.publishedMeta', {
              version: page.version,
              ago: longAgo(page.publishedAt, now),
            })}
          </small>
        )}
      </div>
      <Part open={page !== null}>
        {link && <LinkRow share={share} page={link} live={page !== null} />}
      </Part>
      {share.targets && (
        <div className="k-share-block">
          <SegmentedControl<SharingTarget>
            aria-label={t('share.publishTo')}
            variant="tray"
            size="lg"
            fullWidth
            value={share.target}
            disabled={doing !== null || pending !== null}
            onChange={share.chooseTarget}
            options={[
              { value: 'kettu', label: t('share.targets.kettu') },
              { value: 'cloudflare', label: t('share.targets.cloudflare') },
            ]}
          />
        </div>
      )}
      <div className="k-share-block">
        {levels && (
          <SegmentedControl<ShareAccess | 'unknown'>
            aria-label={t('share.who')}
            variant="tray"
            size="lg"
            fullWidth
            // Without an answer none is known to be the page's; the notice says which it may be.
            value={pending ? 'unknown' : share.access}
            disabled={doing !== null || pending !== null}
            onChange={(next) => next !== 'unknown' && share.setAccess(next)}
            options={SHARE_ACCESS.map((access) => ({
              value: access,
              label: t(`share.access.${access}`),
            }))}
          />
        )}
        {!page && !toKettu && share.cloudflare && (
          <InputGroup>
            <InputGroupInput
              readOnly
              dir="ltr"
              className="k-share-address"
              aria-label={t('share.targets.cloudflare')}
              value={`${share.cloudflare.subdomain}.workers.dev`}
            />
          </InputGroup>
        )}
        <Hint share={share} />
      </div>
      <Part open={showCode}>
        <CodeRow share={share} />
      </Part>
      <Notice share={share} onSettings={onSettings} />
      <Act share={share} onSettings={onSettings} />
      <Part open={(page !== null && canManage) || (pending !== null && !pending.otherAccount)}>
        <Foot share={share} />
      </Part>
    </div>
  )
}

function LinkRow({
  share,
  page,
  live,
}: {
  share: Share
  page: NonNullable<Share['page']>
  live: boolean
}) {
  const { t } = useTranslation('artifacts')
  // The code goes with the link while the page is known to ask for one.
  const code = share.access === 'code' ? page.code : null
  const text = code ? t('share.copyWithCode', { url: page.url, code }) : page.url
  const [copied, setCopied] = useState<string | null>(null)
  useEffect(() => {
    if (copied === null) return
    const timer = setTimeout(() => setCopied(null), 2000)
    return () => clearTimeout(timer)
  }, [copied])
  // A link and code copied before a change no longer count as copied.
  const done = copied === text
  const row = useRef<HTMLDivElement>(null)
  const copy = (): void => {
    void copyText(text, row.current).then((ok) => {
      if (ok) setCopied(text)
      else toast(t('share.copyFailed'), undefined, { tone: 'warning' })
    })
  }
  // The publisher's own page that is not public opens through a one-time address, so neither its
  // code nor a sign-in in the browser is needed; anything else opens the page's own address. The
  // web client opens the plain address, as a window opened after a request may be blocked there.
  const openPage = (event: React.MouseEvent<HTMLAnchorElement>): void => {
    if (isWeb || page.access === 'public' || !share.canManage) return
    event.preventDefault()
    void share.openLink().then((result) => {
      window.open('url' in result ? result.url : page.url, '_blank', 'noreferrer')
    })
  }
  const label = done ? t('share.copied') : t(code ? 'share.copyBoth' : 'share.copy')
  return (
    <div className="k-share-row k-share-row--link" ref={row}>
      <InputGroup>
        <InputGroupInput
          readOnly
          dir="ltr"
          className="k-share-address"
          aria-label={t('share.url')}
          title={page.url}
          value={shortAddress(page.url)}
          onFocus={(event) => event.currentTarget.select()}
          // Copied by hand, the address is the whole one.
          onCopy={(event) => {
            event.preventDefault()
            event.clipboardData.setData('text/plain', page.url)
          }}
        />
        <InputGroupAddon align="inline-end">
          <Tooltip>
            <TooltipTrigger
              render={
                <InputGroupButton
                  size="icon-xs"
                  variant="quiet"
                  nativeButton={false}
                  aria-label={t('share.openInBrowser')}
                  render={<a href={page.url} target="_blank" rel="noreferrer" onClick={openPage} />}
                />
              }
            >
              <Icon icon={LinkSquare02Icon} size={14} />
            </TooltipTrigger>
            <TooltipContent>{t('share.openInBrowser')}</TooltipContent>
          </Tooltip>
        </InputGroupAddon>
      </InputGroup>
      <Button
        variant="outline"
        data-share-focus={live ? 'copy' : undefined}
        aria-label={label}
        // What is on its way may make the link or the code useless.
        disabled={share.doing !== null && share.doing.kind !== 'update'}
        onClick={copy}
      >
        <Icon icon={done ? Tick02Icon : Copy01Icon} size={14} />
        {t('share.copyButton')}
      </Button>
    </div>
  )
}

/** One line on who can open it, or on what is changing and how it is until then. */
function Hint({ share }: { share: Share }) {
  const { t } = useTranslation('artifacts')
  const onHost = useHostContext()
  const { page, doing, target, access } = share
  if (page && doing?.kind === 'access') {
    return (
      <p className="k-share-line k-share-wait" aria-live="polite">
        <Spinner className="size-3.5" />
        <span>
          {t(share.unsure ? 'share.changingUnsure' : 'share.changing', {
            to: t(`share.access.${doing.to}`),
            from: t(`share.access.${access}`),
          })}
        </span>
      </p>
    )
  }
  let text: string
  if (share.codeInvalid) {
    return (
      <p role="alert" className="k-share-line" data-tone="bad">
        {t('share.codeInvalid')}
      </p>
    )
  }
  // The notice says how it may stand; a line here would say what is no longer sure.
  if (share.unsure || share.pending) return null
  if (target === 'cloudflare') {
    text = page || share.cloudflare ? t('share.cloudflarePublic') : t('share.selfHosted.connect')
  } else if (page || share.signedIn) {
    text = t(access === 'code' && page?.code ? 'share.codeCopied' : `share.accessHint.${access}`)
  } else {
    text = t('share.needKettu', onHost)
  }
  return (
    <p className="k-share-line" aria-live="polite">
      {text}
    </p>
  )
}

function CodeRow({ share }: { share: Share }) {
  const { t } = useTranslation('artifacts')
  const { page, doing } = share
  const busy = doing !== null
  const changing = doing?.kind === 'code'
  return (
    <div className="k-share-row k-share-row--code">
      <InputGroup>
        <InputGroupAddon className="k-share-label">{t('share.codeLabel')}</InputGroupAddon>
        <InputGroupInput
          dir="ltr"
          className="k-share-code"
          value={share.typed}
          maxLength={ACCESS_CODE_MAX}
          readOnly={busy}
          autoComplete="off"
          spellCheck={false}
          aria-label={t('share.codeLabel')}
          aria-invalid={share.codeInvalid || undefined}
          onChange={(event) => share.type(event.target.value)}
          onKeyDown={(event) => {
            const composing = event.nativeEvent.isComposing || event.keyCode === 229
            if (event.key !== 'Enter' || composing) return
            event.preventDefault()
            if (page) share.saveCode()
            else share.publish()
          }}
        />
        <InputGroupAddon align="inline-end">
          {changing ? (
            <Spinner className="mr-1 size-3.5" />
          ) : share.codeDirty ? (
            // Not `disabled`, which would dim the whole field while the code is being typed.
            <InputGroupButton
              aria-disabled={share.codeInvalid || undefined}
              className="aria-disabled:opacity-40"
              onClick={share.saveCode}
            >
              {t('share.saveCode')}
            </InputGroupButton>
          ) : (
            <Tooltip>
              <TooltipTrigger
                render={
                  <InputGroupButton
                    size="icon-xs"
                    variant="quiet"
                    aria-label={t('share.newCode')}
                    aria-disabled={busy || undefined}
                    onClick={() => !busy && share.newCode()}
                  />
                }
              >
                <Icon icon={RefreshIcon} size={14} />
              </TooltipTrigger>
              <TooltipContent>{t(page ? 'share.newCodeHint' : 'share.newCode')}</TooltipContent>
            </Tooltip>
          )}
        </InputGroupAddon>
      </InputGroup>
    </div>
  )
}

/** What went wrong or needs the user, how the page stands now, and the next step. */
function Notice({ share, onSettings }: { share: Share; onSettings: () => void }) {
  const found = useNotice(share, onSettings)
  // Said until it has closed, so it does not empty first.
  const [last, setLast] = useState(found)
  const key = (notice: typeof found): string => `${notice?.text}|${notice?.next?.label}`
  if (found && key(found) !== key(last)) setLast(found)
  const notice = found ?? last
  return (
    <Part open={found !== null}>
      {notice && (
        <div
          className="k-share-notice"
          data-tone={notice.tone}
          role={notice.tone === 'plain' ? 'status' : 'alert'}
        >
          <p>{notice.text}</p>
          {notice.next && (
            <Button
              variant="outline"
              size="sm"
              disabled={notice.next.busy || share.doing !== null}
              onClick={notice.next.run}
            >
              {notice.next.busy && <Spinner className="size-3.5" />}
              {notice.next.label}
            </Button>
          )}
        </div>
      )}
    </Part>
  )
}

interface NoticeOf {
  tone: 'bad' | 'warn' | 'plain'
  text: string
  next?: { label: string; run: () => void; busy?: boolean }
}

function useNotice(share: Share, onSettings: () => void): NoticeOf | null {
  const { t } = useTranslation('artifacts')
  const { page, failure, stopped, full } = share
  const settings = { label: t('share.openSettings'), run: onSettings }
  const check = { label: t('share.checkAgain'), run: share.check, busy: share.checking }
  const again = { label: t('share.tryAgain'), run: share.retry }
  if (share.doing) return null
  if (share.pending) {
    const may = t(`share.pending.${share.pending.access}`)
    if (share.pending.otherAccount) {
      return {
        tone: 'bad',
        text: t('share.failedStill', { reason: may, still: t('share.pending.otherAccount') }),
      }
    }
    const reason = t(share.unreached ? 'share.pending.unreached' : 'share.pending.unanswered')
    return {
      tone: 'bad',
      text: t('share.failedStill', { reason, still: may }),
      next: { ...check, label: t('share.check') },
    }
  }
  if (page && share.unsure) {
    return { tone: 'bad', text: t(`share.unsure.${share.access}`), next: check }
  }
  if (failure?.failed === 'unsaved') return { tone: 'bad', text: failure.message, next: again }
  if (failure) {
    const reason = t(`share.failures.${failure.failed}`, { count: share.workers })
    const { kind } = failure.doing
    const still = !page
      ? null
      : kind === 'access'
        ? t(`share.still.${page.access}`)
        : kind === 'code'
          ? t('share.still.oldCode')
          : kind === 'stop'
            ? t('share.still.online')
            : null
    const next = {
      invalid_token: settings,
      no_account: settings,
      worker_limit: settings,
      storage_full: settings,
      signed_out: share.signIn ? { label: t('share.signIn'), run: share.signIn } : undefined,
      network: again,
      rate_limited: again,
      unavailable: again,
      failed: again,
      invalid_code: undefined,
      no_subdomain: undefined,
      other_account: undefined,
      page_too_large: undefined,
      taken_down: undefined,
      encryption: undefined,
      not_found: undefined,
    }[failure.failed]
    return { tone: 'bad', text: still ? t('share.failedStill', { reason, still }) : reason, next }
  }
  if (share.unmatched) return { tone: 'warn', text: t('share.unmatched'), next: settings }
  if (page?.codeLocked && share.canManage) {
    return {
      tone: 'warn',
      text: t('share.codeLocked'),
      next: { label: t('share.newCode'), run: share.newCode },
    }
  }
  if (share.unreached && (page || share.signedIn)) {
    return { tone: 'warn', text: t(page ? 'share.unreachedPage' : 'share.unreached'), next: check }
  }
  if (full) {
    const size = { used: storageBytes(full.used), limit: storageBytes(full.limit) }
    return { tone: 'bad', text: t('share.full', size), next: settings }
  }
  if (stopped)
    return { tone: 'plain', text: t(stopped.code ? 'share.stoppedCode' : 'share.stopped') }
  if (share.notMade) return { tone: 'plain', text: t('share.notMade') }
  if (share.skipped && share.target === 'kettu' && share.signedIn) {
    return {
      tone: 'warn',
      text: t('share.failedStill', {
        reason: t('share.autoSkipped'),
        still: t(`share.failures.${share.skipped}`),
      }),
      next: share.skipped === 'storage_full' ? settings : undefined,
    }
  }
  return null
}

/** The panel's one light blue button: publish, bring up to date, or what has to come first. */
function Act({ share, onSettings }: { share: Share; onSettings: () => void }) {
  const { t } = useTranslation('artifacts')
  const { page, doing, target } = share
  const why = pageNote(share, t)
  let act: {
    label: string
    busy: boolean
    disabled?: boolean
    run: () => void
    note?: string
  } | null
  if (page && !share.canManage) {
    const signsIn = target === 'kettu' && !share.signedIn && share.signIn
    act = signsIn
      ? { label: t('share.signIn'), busy: share.signingIn, run: signsIn }
      : target === 'cloudflare'
        ? { label: t('share.openSettings'), busy: false, run: onSettings }
        : null
  } else if (page) {
    act =
      share.behind && !share.follows
        ? {
            label: share.versionBehind
              ? t('share.update', { version: share.head })
              : t('share.updateDiagrams'),
            busy: doing?.kind === 'update',
            disabled: doing !== null || share.asking,
            run: share.update,
          }
        : null
  } else if (target === 'cloudflare' && !share.cloudflare) {
    act = { label: t('share.openSettings'), busy: false, run: onSettings }
  } else if (target === 'kettu' && !share.signedIn) {
    act = share.signIn
      ? { label: t('share.signIn'), busy: share.signingIn, run: share.signIn }
      : null
  } else {
    act = {
      label: t(doing?.kind === 'publish' ? 'share.publishing' : 'share.publish'),
      busy: doing?.kind === 'publish',
      disabled:
        doing !== null || share.codeInvalid || share.full !== null || share.pending !== null,
      run: share.publish,
      note: share.showsNote ? t('share.disclosure') : undefined,
    }
  }
  const [last, setLast] = useState(act)
  if (act && (act.label !== last?.label || act.note !== last?.note)) setLast(act)
  const drawn = act ?? last
  return (
    <>
      {why && <p className="k-share-line k-share-why">{why}</p>}
      <Part open={act !== null}>
        {drawn && (
          <div className="k-share-act">
            {drawn.note && <p className="k-share-line">{drawn.note}</p>}
            <Button
              data-share-focus="act"
              aria-busy={act?.busy || undefined}
              disabled={act === null || act.busy || act.disabled}
              onClick={() => act?.run()}
            >
              {act?.busy && <Spinner className="size-3.5" />}
              {drawn.label}
            </Button>
          </div>
        )}
      </Part>
    </>
  )
}

/** Why a published page cannot be changed here. */
function pageNote(share: Share, t: TFunction<'artifacts'>): string | null {
  const { page } = share
  if (!page || share.canManage) return null
  if (page.target === 'cloudflare') {
    return t(share.cloudflare ? 'share.otherAccount' : 'share.noAccountPublished')
  }
  if (share.cloudOff) return t('share.selfHosted.published')
  if (!share.signedIn) return t('share.signedOutPublished')
  return page.accountEmail
    ? t('share.otherKettu', { email: page.accountEmail })
    : t('share.otherKettuUnnamed')
}

/** Which version the page shows, and stopping, which asks once in the same place. */
function Foot({ share }: { share: Share }) {
  const { t } = useTranslation('artifacts')
  const { doing, page, pending } = share
  const stopping = doing?.kind === 'stop'
  if (share.asking || stopping) {
    return (
      <div className="k-share-foot" role="group" aria-label={t('share.stop')}>
        <span aria-live="polite">
          {t(stopping ? 'share.stopping' : pending ? 'share.pending.stopAsk' : 'share.stopAsk')}
        </span>
        {!stopping && (
          <Button
            variant="outline"
            size="sm"
            data-share-focus="cancel"
            onClick={() => share.ask(false)}
          >
            {t('share.cancel')}
          </Button>
        )}
        <Button
          variant="destructive"
          size="sm"
          aria-busy={stopping || undefined}
          disabled={doing !== null}
          onClick={share.stop}
        >
          {stopping && <Spinner className="size-3.5" />}
          {t('share.stopNow')}
        </Button>
      </div>
    )
  }
  return (
    <div className="k-share-foot">
      <span>
        {!page
          ? t('share.pending.foot')
          : share.follows
            ? t('share.follows')
            : share.versionBehind && share.diagramsBehind
              ? t('share.behindVersionAndDiagrams', { version: page.version })
              : share.versionBehind
                ? t('share.behind', { version: page.version })
                : share.diagramsBehind
                  ? t('share.behindDiagrams')
                  : t('share.newest')}
      </span>
      <Button
        variant="ghost"
        size="sm"
        data-share-focus="stop"
        disabled={doing !== null}
        onClick={() => share.ask(true)}
      >
        {t('share.stop')}
      </Button>
    </div>
  )
}

/** The keyboard goes on where the panel does, when what had the focus is gone. */
function useKeepFocus(root: React.RefObject<HTMLDivElement | null>, share: Share): void {
  const on = share.page !== null
  const { asking } = share
  const busy = share.doing !== null
  const before = useRef({ on, asking })
  useEffect(() => {
    // The buttons take the focus only once what was on its way has ended.
    if (busy) return
    const { on: was, asking: asked } = before.current
    before.current = { on, asking }
    const to =
      was !== on ? (on ? 'copy' : 'act') : asking !== asked ? (asking ? 'cancel' : 'stop') : null
    if (to === null || !root.current) return
    const { activeElement } = document
    if (activeElement && activeElement !== document.body && !root.current.contains(activeElement)) {
      return
    }
    root.current
      .querySelector<HTMLElement>(`[data-share-focus="${to}"]`)
      ?.focus({ preventScroll: true })
  }, [on, asking, busy, root])
}

/**
 * Escape first takes back a typed code or the question about stopping, and only then closes the
 * panel. Listens before the popover does, which takes the key on the window as it is captured.
 */
function useEscape(share: Share): void {
  const now = useRef(share)
  useEffect(() => {
    now.current = share
  })
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing) return
      const { codeDirty, codeInvalid, asking, doing, resetCode, ask } = now.current
      if (codeDirty || codeInvalid) resetCode()
      else if (asking && !doing) ask(false)
      else return
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
}
