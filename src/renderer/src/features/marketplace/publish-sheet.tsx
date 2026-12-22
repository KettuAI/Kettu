// Publish something new: pick what to publish from this computer, a folder or an archive, or an
// agent; a second tab holds a GitHub repository. Kettu checks it, and the publish page opens with
// the result.

import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  ArrowUpRight01Icon,
  Cancel01Icon,
  Folder01Icon,
  InformationCircleIcon,
  Message01Icon,
  Upload01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PublishPlan } from '@shared/agent-host'
import type { PublishCandidate } from '@shared/market-inspect'
import type { MarketProblem, MineListing } from '@shared/market-publish'
import { classifySheetPlan, startReviewFailureMessage } from '@shared/market-publish-flow'
import { THEME_PACKAGE_MAX_BYTES } from '@shared/themes'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Dialog } from '@renderer/components/ui/dialog'
import { SettingsDialogContent } from '@renderer/features/settings/settings-dialog'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { homeShort } from './model'
import { openPublishReview, problemsOf, type PublishFlowInit } from './publish-flow'
import {
  bytesToBase64,
  pickWebZipFile,
  useKindName,
  useLocalPublishables,
  type LocalPublishable,
} from './publish-sources'
import { usePickFolder, usePublishedStore } from './published-hooks'
import { askAgent, listingSubject } from './published-model'
import { FlowError, PickCard } from './publish-parts'
import { ItemTile } from './tiles'
import './publish-flow.css'

const DOCS_PUBLISH_URL = 'https://kettu.sh/docs/marketplace/publishing'

type Source = 'folder' | 'github'
type Tab = 'here' | 'github'

type GithubState =
  | { kind: 'idle' }
  | { kind: 'working' }
  | { kind: 'found'; source: string; url: string; commit: string | null; items: PublishCandidate[] }
  | { kind: 'failed'; title: string; message: string; problems: MarketProblem[] }

/** The listing of the account that a package of a repo would give a new version, if any. */
function listedAs(mine: MineListing[], item: PublishCandidate): MineListing | null {
  const slug = item.slug
  if (!slug) return null
  return mine.find((listing) => listing.slug === slug && listing.kind === item.kind) ?? null
}

export function PublishSheet({ github, onClose }: { github: string | null; onClose: () => void }) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const pickFolder = usePickFolder()
  const kindName = useKindName()
  const local = useLocalPublishables()
  const store = usePublishedStore()
  const mine = store((s) => s.published?.mine?.listings ?? [])
  const localDesktop = !isWeb && scope.hostId === null
  const [tab, setTab] = useState<Tab>(github !== null ? 'github' : 'here')
  const [source, setSource] = useState<Source | null>(github !== null ? 'github' : null)
  const [url, setUrl] = useState(github ?? '')
  const [repo, setRepo] = useState<GithubState>({ kind: 'idle' })
  // The items to publish, each on a page of its own, in the order they are listed.
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [staging, setStaging] = useState(false)
  const [zipBusy, setZipBusy] = useState(false)
  const [zipError, setZipError] = useState<string | null>(null)
  const open = useRef(true)

  useEffect(() => {
    open.current = true
    // The cards say which of these are listed already, which the host's answer holds.
    if (!store.getState().published && !store.getState().loading) void store.getState().load()
    return () => {
      open.current = false
    }
  }, [store])

  const discardFolder = (path: string) =>
    void scope.request('market.discardPublishStaging', { path }).catch(() => {})
  /** A staged copy that arrives after the sheet closed is of no use to anyone. */
  const discard = (plan: PublishPlan) => {
    if (plan.stagedPath) discardFolder(plan.stagedPath)
  }

  /** Goes on to the review page with a staged copy, or says what was found. */
  const adopt = (plan: PublishPlan, address = ''): GithubState | null => {
    if (!open.current) {
      discard(plan)
      return null
    }
    const action = classifySheetPlan(plan)
    if (action.kind === 'review') {
      openPublishReview(action.init)
      onClose()
      return null
    }
    if (action.kind === 'github-candidates') {
      return {
        kind: 'found',
        source: action.source,
        url: address,
        commit: plan.github?.commit ?? null,
        items: action.items,
      }
    }
    if (action.discardFolder) discardFolder(action.discardFolder)
    return {
      kind: 'failed',
      title: t('marketplace:publishFlow.sheet.error.nothing'),
      message: t('marketplace:publishFlow.sheet.error.nothingText'),
      problems: plan.problems,
    }
  }

  const failed = (error: unknown): GithubState => ({
    kind: 'failed',
    title: t('marketplace:publishFlow.sheet.error.fetch'),
    message: errorMessage(error),
    problems: problemsOf(error),
  })

  const fetchRepo = async () => {
    const address = url.trim()
    if (!address) return
    setRepo({ kind: 'working' })
    setPicked(new Set())
    try {
      const next = adopt(
        await scope.request('market.checkGithubPublish', { url: address }),
        address,
      )
      if (open.current) setRepo(next ?? { kind: 'idle' })
    } catch (error) {
      if (open.current) setRepo(failed(error))
    }
  }

  /** Stages every picked item from the download they were listed from, then opens the first. */
  const reviewPicked = async () => {
    // A pick is of the repository that was listed, whatever the field says by now.
    if (repo.kind !== 'found' || staging) return
    const items = repo.items.filter((item) => picked.has(item.subpath))
    const inits: PublishFlowInit[] = []
    setStaging(true)
    try {
      for (const item of items) {
        const plan = await scope.request('market.checkGithubPublish', {
          url: repo.url,
          subpath: item.subpath,
          ...(repo.commit ? { commit: repo.commit } : {}),
        })
        const action = classifySheetPlan(plan)
        if (action.kind === 'review') inits.push(action.init)
        else discard(plan)
        if (!open.current) break
        if (action.kind !== 'review') {
          for (const init of inits) discardFolder(init.folder)
          setRepo({
            kind: 'failed',
            title: t('marketplace:publishFlow.sheet.error.item', { name: item.name }),
            message: t('marketplace:publishFlow.sheet.error.nothingText'),
            problems: plan.problems,
          })
          return
        }
      }
      const [first, ...next] = inits
      if (!open.current) for (const init of inits) discardFolder(init.folder)
      else if (first) {
        openPublishReview({ ...first, next })
        onClose()
      }
    } catch (error) {
      for (const init of inits) discardFolder(init.folder)
      if (open.current) setRepo(failed(error))
    } finally {
      if (open.current) setStaging(false)
    }
  }

  const togglePick = (subpath: string) =>
    setPicked((now) => {
      const next = new Set(now)
      if (!next.delete(subpath)) next.add(subpath)
      return next
    })

  const submitRepo = (event: FormEvent) => {
    event.preventDefault()
    void fetchRepo()
  }

  const pickLocalFolder = () =>
    void pickFolder().then((path) => {
      if (!path || !open.current) return
      openPublishReview({ folder: path, label: homeShort(path) })
      onClose()
    })

  const pickDesktopZip = () =>
    void scope.api.dialogs.choosePublishZip().then((path) => {
      if (!path || !open.current) return
      openPublishReview({ folder: path, label: homeShort(path) })
      onClose()
    })

  const pickWebZip = async () => {
    setZipError(null)
    const file = await pickWebZipFile()
    if (!file) return
    if (file.size > THEME_PACKAGE_MAX_BYTES) {
      setZipError(
        t('marketplace:redesign.publish.zipTooLarge', {
          mb: Math.round(THEME_PACKAGE_MAX_BYTES / (1024 * 1024)),
        }),
      )
      return
    }
    setZipBusy(true)
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const plan = await scope.request('market.checkZipPublish', {
        fileName: file.name,
        dataBase64: bytesToBase64(bytes),
      })
      const next = adopt(plan)
      if (next?.kind === 'failed' && open.current) {
        setZipError(startReviewFailureMessage(plan, next.message))
      }
    } catch (error) {
      if (open.current) setZipError(errorMessage(error))
    } finally {
      if (open.current) setZipBusy(false)
    }
  }

  const toggle = (next: Source) => {
    setZipError(null)
    setSource((now) => (now === next ? null : next))
  }

  const reviewLocal = (item: LocalPublishable) => {
    openPublishReview({ folder: item.path, label: homeShort(item.path) })
    onClose()
  }

  const stateText = (listing: MineListing): string =>
    t(`marketplace:publishFlow.sheet.state.${listing.visibility}`)
  const lineOf = (item: LocalPublishable): string =>
    item.listed
      ? [kindName(item.kind), stateText(item.listed), item.listed.current]
          .filter(Boolean)
          .join(' · ')
      : `${kindName(item.kind)} · ${homeShort(item.path)}`

  const showLocal = source !== 'folder' && local.length > 0
  const folderCardText = localDesktop
    ? t('marketplace:publishFlow.sheet.source.folderOrZip')
    : isWeb
      ? t('marketplace:publishFlow.sheet.source.zipOnly')
      : t('marketplace:publishFlow.sheet.source.folderOnly')
  const folderCardLine = isWeb
    ? t('marketplace:publishFlow.sheet.source.zipLine')
    : localDesktop
      ? t('marketplace:publishFlow.sheet.source.folderLine')
      : t('marketplace:publishFlow.sheet.source.folderRemoteLine')

  return (
    <Dialog protected surface="publish" open onOpenChange={(next) => !next && onClose()}>
      <SettingsDialogContent className="mx-sheet-dialog pf-sheet">
        <header className="mx-sheet-head">
          <span className="pf-sheet__mark" aria-hidden="true">
            <Icon icon={Upload01Icon} size={19} />
          </span>
          <div className="mx-sheet-head__text">
            <h2 className="mx-sheet-head__title">{t('marketplace:publishPage.list.publishNew')}</h2>
            <p className="mx-sheet-head__sub">{t('marketplace:publishFlow.sheet.subtitle')}</p>
          </div>
          <button
            type="button"
            className="mx-sheet-head__close"
            aria-label={t('common:actions.close')}
            onClick={onClose}
          >
            <Icon icon={Cancel01Icon} size={16} />
          </button>
        </header>

        <div className="mx-sheet-body pf-sheet__body">
          <SegmentedControl
            aria-label={t('marketplace:publishPage.sheet.tabs')}
            variant="tray"
            size="sm"
            value={tab}
            onChange={(next) => {
              setTab(next)
              setZipError(null)
              setSource(next === 'github' ? 'github' : null)
            }}
            options={[
              { value: 'here', label: t('marketplace:publishPage.sheet.here') },
              { value: 'github', label: t('marketplace:publishPage.sheet.github') },
            ]}
          />
          {tab === 'here' && showLocal && (
            <section className="pf-sec">
              <div className="pf-lbl">
                <span>{t('marketplace:publishFlow.sheet.here')}</span>
                <small>{t('marketplace:publishFlow.sheet.found', { count: local.length })}</small>
              </div>
              <div className="pf-cards" data-cols="2">
                {local.map((item) => (
                  <PickCard
                    key={item.key}
                    tile={item.tile}
                    name={item.name}
                    line={lineOf(item)}
                    pill={item.listed ? t('marketplace:publishFlow.sheet.newVersion') : null}
                    onClick={() => reviewLocal(item)}
                  />
                ))}
              </div>
            </section>
          )}

          {tab === 'here' && (
            <section className="pf-sec">
              <div className="pf-lbl">
                <span>{t('marketplace:publishFlow.sheet.elsewhere')}</span>
              </div>
              <div className="pf-cards" data-cols="2">
                <PickCard
                  kind="source"
                  tile={<Icon icon={Folder01Icon} size={18} />}
                  name={folderCardText}
                  line={folderCardLine}
                  on={localDesktop ? source === 'folder' : undefined}
                  busy={zipBusy}
                  disabled={zipBusy}
                  onClick={() => {
                    if (localDesktop) toggle('folder')
                    else if (isWeb) void pickWebZip()
                    else pickLocalFolder()
                  }}
                />
                <PickCard
                  kind="source"
                  tile={<Icon icon={Message01Icon} size={18} />}
                  name={t('marketplace:publishFlow.sheet.source.agent')}
                  line={t('marketplace:publishFlow.sheet.source.agentLine')}
                  onClick={() => {
                    onClose()
                    askAgent(t('marketplace:published.askPrompt'), null)
                  }}
                />
              </div>
              {zipError && (
                <FlowError
                  title={t('marketplace:publishFlow.sheet.error.zip')}
                  message={zipError}
                />
              )}
            </section>
          )}

          {source === 'folder' && localDesktop && (
            <section className="pf-sec pf-pick">
              <Button size="md" variant="secondary" onClick={pickLocalFolder}>
                {t('marketplace:publishFlow.sheet.menu.folder')}
              </Button>
              <Button size="md" variant="secondary" onClick={pickDesktopZip}>
                {t('marketplace:publishFlow.sheet.menu.zip')}
              </Button>
            </section>
          )}

          {tab === 'github' && (
            <section className="pf-sec">
              <form className="pf-url" onSubmit={submitRepo}>
                <input
                  autoFocus
                  spellCheck={false}
                  autoComplete="off"
                  aria-label={t('marketplace:publishFlow.sheet.source.github')}
                  placeholder={t('marketplace:publishFlow.sheet.githubPlaceholder')}
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                />
                <Button
                  size="md"
                  variant="primary"
                  type="submit"
                  loading={repo.kind === 'working'}
                  disabled={!url.trim() || staging}
                >
                  {t('marketplace:publishFlow.sheet.fetch')}
                </Button>
              </form>
              {repo.kind === 'failed' && (
                <FlowError
                  title={repo.title}
                  message={repo.message}
                  problems={repo.problems}
                  action={
                    <Button size="sm" variant="secondary" onClick={() => void fetchRepo()}>
                      {t('marketplace:publishFlow.sheet.error.again')}
                    </Button>
                  }
                />
              )}
              {repo.kind === 'found' && (
                <>
                  <div className="pf-lbl">
                    <span>
                      {t('marketplace:publishFlow.sheet.foundIn', {
                        count: repo.items.length,
                        source: repo.source,
                      })}
                    </span>
                    <small>{t('marketplace:publishFlow.sheet.pickSome')}</small>
                  </div>
                  <div className="pf-cards" data-cols="2">
                    {repo.items.map((item) => {
                      const listed = listedAs(mine, item)
                      return (
                        <PickCard
                          key={`${item.kind}:${item.subpath}`}
                          tile={
                            <ItemTile
                              subject={listingSubject({
                                kind: item.kind,
                                slug: item.slug ?? item.subpath,
                              })}
                              size="compact"
                            />
                          }
                          name={item.name}
                          line={`${kindName(item.kind)} · ${item.subpath || repo.source}`}
                          pill={listed ? t('marketplace:publishFlow.sheet.newVersion') : null}
                          on={picked.has(item.subpath)}
                          disabled={staging}
                          onClick={() => togglePick(item.subpath)}
                        />
                      )
                    })}
                  </div>
                </>
              )}
            </section>
          )}

          {tab === 'here' && source === null && (
            <p className="pf-note">
              <Icon icon={InformationCircleIcon} size={14} />
              <span>
                {t('marketplace:publishFlow.sheet.manifests')}{' '}
                <a
                  className="pf-link"
                  href={DOCS_PUBLISH_URL}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  {t('marketplace:publishFlow.sheet.formatGuide')}
                  <Icon icon={ArrowUpRight01Icon} size={12} />
                </a>
              </span>
            </p>
          )}
        </div>

        <div className="mx-sheet-foot">
          <span className="mx-sheet-foot__note">
            <Icon icon={InformationCircleIcon} size={14} />
            {tab === 'github' && repo.kind === 'found' && repo.commit
              ? t('marketplace:publishFlow.sheet.pinned', { commit: repo.commit.slice(0, 7) })
              : t('marketplace:publishFlow.sheet.noUpload')}
          </span>
          <div className="mx-sheet-foot__acts">
            <Button size="md" variant="secondary" onClick={onClose}>
              {t('common:actions.cancel')}
            </Button>
            {tab === 'github' && repo.kind === 'found' && (
              <Button
                size="md"
                variant="primary"
                loading={staging}
                disabled={picked.size === 0}
                onClick={() => void reviewPicked()}
              >
                {t('marketplace:publishFlow.sheet.review', { count: picked.size })}
              </Button>
            )}
          </div>
        </div>
      </SettingsDialogContent>
    </Dialog>
  )
}
