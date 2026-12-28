// Publish something new: pick it among what is on this computer, or from a GitHub repository; a
// folder, an archive or an agent stand beside. Kettu checks it, and its draft opens.

import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  ArrowUpRight01Icon,
  Folder01Icon,
  FolderOpenIcon,
  Message01Icon,
  Upload01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PublishPlan } from '@shared/agent-host'
import type { PublishCandidate } from '@shared/market-inspect'
import {
  isPublishableKind,
  isSourcedFrom,
  type MarketProblem,
  type MineListing,
  type SourceFollow,
} from '@shared/market-publish'
import {
  createPublishSheetRequestGuard,
  startReviewFailureMessage,
} from '@shared/market-publish-flow'
import { THEME_PACKAGE_MAX_BYTES } from '@shared/themes'
import { DropdownMenuSeparator } from '@renderer/components/ui/dropdown-menu'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { GithubNeedAction } from './github-need'
import { githubNeedOfAccess, openPage } from './github-need-model'
import { ItemAlert } from './item-frame'
import {
  DialogPart,
  GlyphTile,
  MarketDialog,
  MarketDialogBody,
  MarketDialogError,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton, MarketChoice, MarketPick, Tray, TrayChoice } from './market-ui'
import { homeShort } from './model'
import { openPublishReview, problemsOf, type PublishFlowInit } from './publish-flow'
import { ProblemList } from './publish-parts'
import {
  bytesToBase64,
  pickWebZipFile,
  useKindName,
  useLocalPublishables,
  type LocalPublishable,
} from './publish-sources'
import { usePickFolder, usePublishedStore } from './published-hooks'
import { askAgent } from './published-model'

const DOCS_PUBLISH_URL = 'https://kettu.sh/docs/marketplace/publishing'

type Tab = 'here' | 'github'

type GithubState =
  | { kind: 'idle' }
  | {
      kind: 'found'
      source: string
      url: string
      github: NonNullable<PublishPlan['github']> | null
      items: PublishCandidate[]
      /** The one thing in it, already checked, whose copy waits until its draft opens. */
      ready: PublishFlowInit | null
    }
  | { kind: 'failed'; title: string; message: string; problems: MarketProblem[] }

/** The listing of the account that a package of a repo would give a new version, if any. */
function listedAs(
  mine: MineListing[],
  item: PublishCandidate,
  repository: string,
): MineListing | null {
  const sourced = mine.find((listing) => isSourcedFrom(listing, repository, item.subpath))
  if (sourced) return sourced
  const slug = item.slug
  if (!slug) return null
  return mine.find((listing) => listing.slug === slug && listing.kind === item.kind) ?? null
}

/** The folder a thing is in, for a line that already names the thing. */
function folderOf(path: string): string {
  const short = homeShort(path).replace(/\\/g, '/').replace(/\/+$/, '')
  return short.slice(0, Math.max(0, short.lastIndexOf('/'))) || short
}

export function PublishSheet({ github, onClose }: { github: string | null; onClose: () => void }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const pickFolder = usePickFolder()
  const kindName = useKindName()
  const found = useLocalPublishables()
  const store = usePublishedStore()
  const mine = store((s) => s.published?.mine?.listings ?? [])
  const localDesktop = !isWeb && scope.hostId === null
  const [tab, setTab] = useState<Tab>(github !== null ? 'github' : 'here')
  const [url, setUrl] = useState(github ?? '')
  const [repo, setRepoState] = useState<GithubState>({ kind: 'idle' })
  const [working, setWorking] = useState(false)
  // What of this computer is picked, by its key; the first until one is.
  const [here, setHere] = useState<string | null>(null)
  // What of the repository is picked: one, or several, each with a draft of its own.
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [several, setSeveral] = useState(false)
  const [staging, setStaging] = useState(false)
  // The latest release, once read, stays to go back to while the branch is picked.
  const [release, setRelease] = useState<string | null>(null)
  const [zipBusy, setZipBusy] = useState(false)
  const [zipError, setZipError] = useState<string | null>(null)
  const [guard] = useState(createPublishSheetRequestGuard)
  // The copy of a checked repository, which goes away unless its draft opens.
  const waiting = useRef<string | null>(null)

  // What is not published yet comes first, as this is where something new starts.
  const local = [...found.filter((item) => !item.listed), ...found.filter((item) => item.listed)]
  const chosen = local.find((item) => item.key === here) ?? local[0] ?? null

  const discardFolder = (path: string) =>
    void scope.request('market.discardPublishStaging', { path }).catch(() => {})
  /** A staged copy that arrives after the sheet closed or a newer check started is discarded. */
  const discard = (plan: PublishPlan) => {
    if (plan.stagedPath) discardFolder(plan.stagedPath)
  }
  const letGo = () => {
    if (waiting.current) discardFolder(waiting.current)
    waiting.current = null
  }
  const setRepo = (next: GithubState) => {
    letGo()
    if (next.kind === 'found' && next.ready) {
      waiting.current = next.ready.stagingRoot ?? next.ready.folder
    }
    setRepoState(next)
  }

  const closeSheet = () => {
    guard.close()
    letGo()
    onClose()
  }

  useEffect(() => {
    guard.reopen()
    // The rows say which of these are listed already, which the host's answer holds.
    if (!store.getState().published && !store.getState().loading) void store.getState().load()
    return () => {
      guard.close()
    }
  }, [guard, store])

  const nothing = (problems: MarketProblem[]): GithubState => ({
    kind: 'failed',
    title: t('publishFlow.sheet.error.nothing'),
    message: t('publishFlow.sheet.error.nothingText'),
    problems,
  })
  const failed = (error: unknown): GithubState => ({
    kind: 'failed',
    title: t('publishFlow.sheet.error.fetch'),
    message: errorMessage(error),
    problems: problemsOf(error),
  })

  const fetchRepo = async (address = url.trim(), follow?: SourceFollow) => {
    if (!address) return
    const seq = guard.begin()
    setWorking(true)
    if (!follow) setRelease(null)
    try {
      const plan = await scope.request('market.checkGithubPublish', {
        url: address,
        ...(follow ? { follow } : {}),
      })
      const action = guard.settle(seq, plan)
      if (action.kind === 'stale') {
        if (action.discardFolder) discardFolder(action.discardFolder)
        return
      }
      // An address that names a ref already says what to publish.
      const named = /\/(?:tree|blob|releases)\//.test(address)
      if (!follow && plan.github?.follow === 'release' && !named) {
        setRelease(plan.github.tag ?? null)
      }
      const base = { url: address, github: plan.github ?? null }
      if (action.kind === 'github-candidates') {
        const [first] = action.items
        // The same things stay picked while what they follow changes.
        setPicked((now) => {
          const kept = action.items.filter((item) => now.has(item.subpath))
          if (follow && kept.length > 0) return new Set(kept.map((item) => item.subpath))
          return new Set(first ? [first.subpath] : [])
        })
        setRepo({
          kind: 'found',
          ...base,
          source: action.source,
          items: action.items,
          ready: null,
        })
      } else if (action.kind === 'review') {
        const item = plan.ask?.item
        if (!item || !isPublishableKind(item.kind) || !plan.github) {
          // A plugin to convert, or an archive to pick from, goes on in its page.
          openPublishReview(action.init)
          closeSheet()
          return
        }
        const { owner, repo: name, subpath } = plan.github
        setPicked(new Set([subpath]))
        setRepo({
          kind: 'found',
          ...base,
          source: `${owner}/${name}`,
          items: [{ kind: item.kind, name: item.name, slug: item.slug, subpath }],
          ready: action.init,
        })
      } else {
        if (action.discardFolder) discardFolder(action.discardFolder)
        setRepo(nothing(plan.problems))
      }
    } catch (error) {
      if (guard.isCurrent(seq)) setRepo(failed(error))
    } finally {
      if (guard.isCurrent(seq)) setWorking(false)
    }
  }

  /** Stages every picked item from the download they were listed from, then opens the first. */
  const openPicked = async () => {
    // A pick is of the repository that was listed, whatever the field says by now.
    if (repo.kind !== 'found' || staging) return
    if (repo.ready) {
      waiting.current = null
      openPublishReview(repo.ready)
      closeSheet()
      return
    }
    const seq = guard.begin()
    const items = repo.items.filter((item) => picked.has(item.subpath))
    const inits: PublishFlowInit[] = []
    const { github } = repo
    const releaseUrl =
      github?.follow === 'release' && github.tag
        ? `https://github.com/${github.owner}/${github.repo}/releases/tag/${encodeURIComponent(github.tag)}`
        : null
    setStaging(true)
    try {
      for (const item of items) {
        const plan = await scope.request('market.checkGithubPublish', {
          url: releaseUrl ?? repo.url,
          subpath: item.subpath,
          ...(github?.commit ? { commit: github.commit } : {}),
          ...(github?.follow ? { follow: github.follow } : {}),
        })
        const action = guard.settle(seq, plan)
        if (action.kind === 'stale') {
          if (action.discardFolder) discardFolder(action.discardFolder)
          for (const init of inits) discardFolder(init.folder)
          return
        }
        if (action.kind === 'review') inits.push(action.init)
        else {
          discard(plan)
          for (const init of inits) discardFolder(init.folder)
          setRepo({
            kind: 'failed',
            title: t('publishFlow.sheet.error.item', { name: item.name }),
            message: t('publishFlow.sheet.error.nothingText'),
            problems: plan.problems,
          })
          return
        }
      }
      const [first, ...next] = inits
      if (!guard.isCurrent(seq)) for (const init of inits) discardFolder(init.folder)
      else if (first) {
        openPublishReview({ ...first, next })
        closeSheet()
      }
    } catch (error) {
      for (const init of inits) discardFolder(init.folder)
      if (guard.isCurrent(seq)) setRepo(failed(error))
    } finally {
      if (guard.isOpen()) setStaging(false)
    }
  }

  const pick = (subpath: string) =>
    setPicked((now) => {
      if (!several) return new Set([subpath])
      const next = new Set(now)
      if (!next.delete(subpath)) next.add(subpath)
      return next
    })

  const submitRepo = (event: FormEvent) => {
    event.preventDefault()
    void fetchRepo()
  }

  const openFolder = (path: string) => {
    openPublishReview({ folder: path, label: homeShort(path) })
    closeSheet()
  }
  const pickLocalFolder = () =>
    void pickFolder().then((path) => {
      if (path && guard.isOpen()) openFolder(path)
    })
  const pickDesktopZip = () =>
    void scope.api.dialogs.choosePublishZip().then((path) => {
      if (path && guard.isOpen()) openFolder(path)
    })
  const pickWebZip = async () => {
    setZipError(null)
    const file = await pickWebZipFile()
    if (!file || !guard.isOpen()) return
    if (file.size > THEME_PACKAGE_MAX_BYTES) {
      setZipError(
        t('redesign.publish.zipTooLarge', {
          mb: Math.round(THEME_PACKAGE_MAX_BYTES / (1024 * 1024)),
        }),
      )
      return
    }
    const seq = guard.begin()
    setZipBusy(true)
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      if (!guard.isCurrent(seq)) return
      const plan = await scope.request('market.checkZipPublish', {
        fileName: file.name,
        dataBase64: bytesToBase64(bytes),
      })
      const action = guard.settle(seq, plan)
      if (action.kind === 'review') {
        openPublishReview(action.init)
        closeSheet()
        return
      }
      if (action.kind !== 'github-candidates' && action.discardFolder) {
        discardFolder(action.discardFolder)
      }
      if (guard.isCurrent(seq)) {
        setZipError(startReviewFailureMessage(plan, t('publishFlow.sheet.error.nothingText')))
      }
    } catch (error) {
      if (guard.isCurrent(seq)) setZipError(errorMessage(error))
    } finally {
      if (guard.isOpen()) setZipBusy(false)
    }
  }

  const access = repo.kind === 'found' ? repo.github?.access : undefined
  const need = access ? githubNeedOfAccess(access) : null
  const stateOf = (listing: MineListing | null) => (
    <span>
      {listing
        ? t('market.publish.out', { version: listing.current ?? '' })
        : t('market.publish.notYet')}
    </span>
  )
  const localLine = (item: LocalPublishable) => `${kindName(item.kind)} · ${folderOf(item.path)}`
  const follow = repo.kind === 'found' ? repo.github?.follow : undefined
  const canFollowRelease = release !== null || follow === 'release'
  const folderButton = isWeb ? (
    <MarketButton busy={zipBusy} onClick={() => void pickWebZip()}>
      {t('publishFlow.sheet.menu.zip')}
    </MarketButton>
  ) : (
    <MarketButton onClick={pickLocalFolder}>{t('publishFlow.sheet.menu.folder')}</MarketButton>
  )

  return (
    <MarketDialog open onOpenChange={(next) => !next && closeSheet()} surface="publish">
      <MarketDialogHead tile={<GlyphTile icon={Upload01Icon} />} title={t('market.publish.new')} />
      <MarketDialogBody>
        <SegmentedControl
          aria-label={t('publishPage.sheet.tabs')}
          variant="tray"
          value={tab}
          onChange={(next) => {
            if (next !== tab) {
              guard.invalidate()
              setWorking(false)
            }
            setTab(next)
            setZipError(null)
          }}
          options={[
            { value: 'here', label: t('market.publish.here') },
            { value: 'github', label: t('market.publish.fromGithub') },
          ]}
        />

        {tab === 'here' &&
          (local.length > 0 ? (
            <DialogPart label={t('market.publish.which')}>
              <div role="radiogroup" aria-label={t('market.publish.which')}>
                <Tray>
                  {local.map((item) => (
                    <TrayChoice
                      key={item.key}
                      on={item === chosen}
                      title={item.name}
                      line={localLine(item)}
                      onSelect={() => setHere(item.key)}
                    >
                      {stateOf(item.listed)}
                    </TrayChoice>
                  ))}
                </Tray>
              </div>
            </DialogPart>
          ) : (
            <div className="mkt-drop">
              <Icon icon={FolderOpenIcon} size={22} />
              <span>{t('publishFlow.sheet.manifests')}</span>
              {folderButton}
            </div>
          ))}
        {tab === 'here' && zipError && <MarketDialogError>{zipError}</MarketDialogError>}

        {tab === 'github' && (
          <>
            <DialogPart label={t('market.add.repository')}>
              <form className="mkt-f" onSubmit={submitRepo}>
                <label className="mkt-in">
                  <input
                    autoFocus
                    spellCheck={false}
                    autoComplete="off"
                    aria-label={t('publishFlow.sheet.source.github')}
                    placeholder={t('market.add.repositoryPlaceholder')}
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                  />
                </label>
                <MarketButton
                  type="submit"
                  look={repo.kind === 'found' ? 'plain' : 'main'}
                  busy={working}
                  disabled={!url.trim() || staging}
                >
                  {t('market.add.look')}
                </MarketButton>
              </form>
            </DialogPart>
            {repo.kind === 'failed' && !working && (
              <div>
                <ItemAlert tone="red" title={repo.title} line={repo.message}>
                  <MarketButton onClick={() => void fetchRepo()}>
                    {t('publishFlow.sheet.error.again')}
                  </MarketButton>
                </ItemAlert>
                <ProblemList problems={repo.problems} />
              </div>
            )}
            {repo.kind === 'found' && (
              <>
                <DialogPart
                  label={
                    <span className="mkt-label-row">
                      {t('market.publish.which')}
                      {repo.items.length > 1 && (
                        <button
                          type="button"
                          className="mkt-link"
                          aria-pressed={several}
                          onClick={() => {
                            setSeveral(!several)
                            // Back to one keeps the first of those picked.
                            const [first] = repo.items.filter((item) => picked.has(item.subpath))
                            if (several && first) setPicked(new Set([first.subpath]))
                          }}
                        >
                          {t(several ? 'market.publish.onlyOne' : 'market.publish.several')}
                        </button>
                      )}
                    </span>
                  }
                >
                  <div
                    role={several ? 'group' : 'radiogroup'}
                    aria-label={t('market.publish.which')}
                  >
                    <Tray>
                      {repo.items.map((item) => (
                        <TrayChoice
                          key={`${item.kind}:${item.subpath}`}
                          many={several}
                          on={picked.has(item.subpath)}
                          disabled={staging || working}
                          title={item.name}
                          line={`${kindName(item.kind)} · ${item.subpath || repo.source}`}
                          onSelect={() => pick(item.subpath)}
                        >
                          {stateOf(listedAs(mine, item, repo.source))}
                        </TrayChoice>
                      ))}
                    </Tray>
                  </div>
                </DialogPart>
                {follow && (
                  <DialogPart label={t('market.publish.newVersions')}>
                    <div
                      className="mkt-2"
                      role="group"
                      aria-label={t('market.publish.newVersions')}
                    >
                      <button
                        type="button"
                        className="mkt-opt"
                        aria-pressed={follow === 'release'}
                        disabled={!canFollowRelease || staging}
                        title={canFollowRelease ? undefined : t('market.publish.noRelease')}
                        onClick={() => {
                          if (follow !== 'release') void fetchRepo(repo.url, 'release')
                        }}
                      >
                        <b>{t('market.publish.followReleases')}</b>
                        <small>{t('market.publish.followReleasesLine')}</small>
                      </button>
                      <button
                        type="button"
                        className="mkt-opt"
                        aria-pressed={follow === 'branch'}
                        disabled={staging}
                        onClick={() => {
                          if (follow !== 'branch') void fetchRepo(repo.url, 'branch')
                        }}
                      >
                        <b>{t('market.publish.followBranch')}</b>
                        <small>{t('market.publish.followBranchLine')}</small>
                      </button>
                    </div>
                  </DialogPart>
                )}
                {need && access && access.state !== 'unknown' && access.state !== 'unsupported' && (
                  <ItemAlert title={t(`githubSource.access.${access.state}`)}>
                    <GithubNeedAction need={need} onLeave={closeSheet} />
                  </ItemAlert>
                )}
              </>
            )}
          </>
        )}
      </MarketDialogBody>
      <MarketDialogFoot
        start={
          tab === 'here' && (
            <MarketPick
              className="mkt-foot-pick"
              label={t('publishFlow.sheet.elsewhere')}
              menuLabel={t('publishFlow.sheet.elsewhere')}
            >
              {(close) => (
                <>
                  {!isWeb && (
                    <MarketChoice
                      icon={Folder01Icon}
                      label={t('publishFlow.sheet.menu.folder')}
                      onSelect={() => {
                        close()
                        pickLocalFolder()
                      }}
                    />
                  )}
                  {(isWeb || localDesktop) && (
                    <MarketChoice
                      icon={FolderOpenIcon}
                      label={t('publishFlow.sheet.menu.zip')}
                      onSelect={() => {
                        close()
                        if (isWeb) void pickWebZip()
                        else pickDesktopZip()
                      }}
                    />
                  )}
                  <MarketChoice
                    icon={Message01Icon}
                    label={t('published.ask')}
                    line={t('publishFlow.sheet.source.agentLine')}
                    onSelect={() => {
                      close()
                      closeSheet()
                      askAgent(t('published.askPrompt'), null)
                    }}
                  />
                  <DropdownMenuSeparator />
                  <MarketChoice
                    icon={ArrowUpRight01Icon}
                    label={t('publishFlow.sheet.formatGuide')}
                    onSelect={() => {
                      close()
                      openPage(DOCS_PUBLISH_URL)
                    }}
                  />
                </>
              )}
            </MarketPick>
          )
        }
      >
        <MarketButton onClick={closeSheet}>{t('market.do.cancel')}</MarketButton>
        <MarketButton
          look="main"
          busy={staging || zipBusy}
          disabled={
            tab === 'here' ? chosen === null : repo.kind !== 'found' || picked.size === 0 || working
          }
          onClick={() => {
            if (tab === 'github') void openPicked()
            else if (chosen) openFolder(chosen.path)
          }}
        >
          {tab === 'github' && picked.size > 1
            ? t('market.publish.openDrafts', { count: picked.size, value: picked.size })
            : t('market.publish.openDraft')}
        </MarketButton>
      </MarketDialogFoot>
    </MarketDialog>
  )
}
