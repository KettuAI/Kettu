// The Add dialog: what a repository on GitHub, a folder or a file has in it, each thing with a tick
// to install it, or an MCP server written in by hand. Nothing comes in before it was asked for.

import { useEffect, useRef, useState, type DragEvent } from 'react'
import { FolderOpenIcon, PlusSignIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  MarketInspectGithubResult,
  MarketInspectItem,
  MarketInspectLocalResult,
} from '@shared/market-inspect'
import {
  defaultSmartAddTab,
  preferredInspectKeys,
  type SmartAddKind,
  type SmartAddTab,
} from '@shared/marketplace-discover'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isMac, isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { gitPluginSource } from '@shared/plugin-git'
import { usePluginInstall } from './plugin-hooks'
import { releaseLocalItems } from './actions'
import { FoundItems } from './market-add-found'
import { useServerForm } from './market-add-server'
import {
  GlyphTile,
  MarketDialog,
  MarketDialogBody,
  MarketDialogError,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton } from './market-ui'
import { homeShort } from './model'
import { ValueField } from './value-field'
import './market-installed.css'

export type { SmartAddKind, SmartAddTab }

export interface SmartAddDialogProps {
  open: boolean
  initialTab?: SmartAddTab
  /** What the user was looking at, which is ticked first in what was found. */
  initialKind?: SmartAddKind
  onOpenChange: (open: boolean) => void
  onInstallGithubItems: (items: MarketInspectItem[], canonicalUrl: string) => void
  onInstallLocalItems: (items: MarketInspectItem[]) => void
  onOpenMcpPaste: (initialText: string) => void
  onServerAdded?: () => void
  onPickWebTheme?: () => void
  onPickWebWorkflow?: () => void
}

export function SmartAddDialog(props: SmartAddDialogProps) {
  return (
    <MarketDialog open={props.open} onOpenChange={props.onOpenChange} surface="install">
      <AddBody {...props} />
    </MarketDialog>
  )
}

const NONE: ReadonlySet<string> = new Set()

/** Looks into a repository. What was found belongs to the address it was asked for, and to no other. */
function useRepository(kind: SmartAddKind) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [address, setAddress] = useState('')
  const [looking, setLooking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<MarketInspectGithubResult | null>(null)
  const [chosen, choose] = useState(NONE)
  const asked = useRef(0)
  const typed = useRef('')
  useEffect(
    () => () => {
      asked.current += 1
    },
    [],
  )

  const forget = () => {
    asked.current += 1
    setLooking(false)
    setError(null)
    setResult(null)
    choose(NONE)
  }
  const type = (next: string) => {
    setAddress(next)
    if (next.trim() === typed.current) return
    typed.current = next.trim()
    forget()
  }
  const look = async () => {
    const url = typed.current
    if (!url || looking) return
    forget()
    const at = asked.current
    setLooking(true)
    try {
      const found = await scope.request('market.inspectGithub', { url })
      if (at !== asked.current) return
      setResult(found)
      choose(new Set(preferredInspectKeys(found.items, kind, false)))
      if (found.items.length === 0) setError(t('redesign.smartAdd.githubEmpty'))
    } catch (reason) {
      if (at === asked.current) setError(errorMessage(reason))
    } finally {
      if (at === asked.current) setLooking(false)
    }
  }
  return { address, type, look, looking, error, result, chosen, choose }
}

/** Looks into a folder or a file. What a check unpacked is let go of unless it is installed. */
function useFolder(kind: SmartAddKind) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [looking, setLooking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<MarketInspectLocalResult | null>(null)
  const [chosen, choose] = useState(NONE)
  const asked = useRef(0)
  const unpacked = useRef<readonly MarketInspectItem[]>([])
  useEffect(
    () => () => {
      asked.current += 1
      releaseLocalItems(scope, unpacked.current)
      unpacked.current = []
    },
    [scope],
  )

  const look = async (path: string) => {
    const at = ++asked.current
    setLooking(true)
    setError(null)
    setResult(null)
    choose(NONE)
    releaseLocalItems(scope, unpacked.current)
    unpacked.current = []
    try {
      const found = await scope.request('market.inspectLocal', { path })
      if (at !== asked.current) {
        releaseLocalItems(scope, found.items)
        return
      }
      unpacked.current = found.items
      setResult(found)
      choose(new Set(preferredInspectKeys(found.items, kind, true)))
      if (found.items.length === 0) setError(found.problem ?? t('redesign.smartAdd.localEmpty'))
    } catch (reason) {
      if (at === asked.current) setError(errorMessage(reason))
    } finally {
      if (at === asked.current) setLooking(false)
    }
  }
  /** Asks for a path first; one that was not given changes nothing. */
  const pick = async (ask: () => Promise<string | null>) => {
    const at = asked.current
    try {
      const path = await ask()
      if (path && at === asked.current) await look(path)
    } catch (reason) {
      if (at === asked.current) setError(errorMessage(reason))
    }
  }
  /** What is installed keeps its files, so closing the dialog does not take them away. */
  const keep = () => {
    unpacked.current = []
  }
  return { look, pick, keep, looking, error, setError, result, chosen, choose }
}

function AddBody({
  initialTab,
  initialKind = 'auto',
  onOpenChange,
  onInstallGithubItems,
  onInstallLocalItems,
  onOpenMcpPaste,
  onServerAdded,
  onPickWebTheme,
  onPickWebWorkflow,
}: SmartAddDialogProps) {
  const { t } = useTranslation('marketplace')
  const [tab, setTab] = useState<SmartAddTab | 'git'>(initialTab ?? defaultSmartAddTab(initialKind))
  const [git, setGit] = useState({ url: '', ref: '', path: '' })
  const [gitError, setGitError] = useState<string | null>(null)
  const [looking, setLooking] = useState(false)
  const asked = useRef(0)
  useEffect(
    () => () => {
      asked.current++
    },
    [],
  )
  const resetPreview = () => {
    asked.current++
    setGitError(null)
    setLooking(false)
  }
  const plugin = usePluginInstall()
  const close = () => onOpenChange(false)
  const repository = useRepository(initialKind)
  const folder = useFolder(initialKind)
  const server = useServerForm({
    onAdded: () => {
      close()
      onServerAdded?.()
    },
    onReview: (text) => {
      close()
      onOpenMcpPaste(text)
    },
  })

  const cancel = <MarketButton onClick={close}>{t('market.do.cancel')}</MarketButton>
  const install = (
    from: typeof repository | typeof folder,
    run: (list: MarketInspectItem[]) => void,
  ) => {
    const list = from.result?.items.filter((item) => item.valid && from.chosen.has(item.key)) ?? []
    if (!from.result || from.result.items.length === 0) return null
    return (
      <MarketButton
        look="main"
        disabled={list.length === 0}
        onClick={() => {
          run(list)
        }}
      >
        {t('market.add.install', {
          count: list.length,
          value: list.length.toLocaleString(currentLocale()),
        })}
      </MarketButton>
    )
  }

  return (
    <>
      <MarketDialogHead
        tile={<GlyphTile icon={PlusSignIcon} />}
        title={t('market.nav.add')}
        line={t('market.nav.addHint')}
      />
      {/* One form around the body and the foot, so the return key does what the main button does. */}
      <form
        onSubmit={(event) => {
          event.preventDefault()
          const field = event.currentTarget.querySelector<HTMLInputElement>('.mkt-in input')
          // Nothing to look at yet: the button shows where to write it.
          if (field?.value.trim() === '') field.focus()
          else if (tab === 'github') void repository.look()
          else if (tab === 'git') {
            const source = gitPluginSource({
              url: git.url.trim(),
              ref: git.ref.trim(),
              path: git.path.trim(),
            })
            if (!source) return setGitError(t('market.add.gitInvalid'))
            if (looking) return
            const at = ++asked.current
            const isCurrent = () => at === asked.current
            setLooking(true)
            setGitError(null)
            void plugin
              .start(source, { isCurrent, onError: (error) => setGitError(errorMessage(error)) })
              .then((ok) => {
                if (!isCurrent()) return
                setLooking(false)
                if (ok) close()
              })
          } else if (tab === 'mcp') void server.add()
        }}
      >
        <MarketDialogBody>
          <SegmentedControl
            aria-label={t('market.nav.add')}
            variant="tray"
            value={tab}
            onChange={(next) => {
              resetPreview()
              setTab(next)
            }}
            options={[
              { value: 'github', label: t('market.add.github') },
              { value: 'git', label: t('market.add.git') },
              { value: 'local', label: t('market.add.folder') },
              { value: 'mcp', label: t('market.add.server') },
            ]}
          />
          {tab === 'github' && <Repository of={repository} />}
          {tab === 'git' && (
            <>
              <ValueField
                autoFocus
                label={t('market.add.repository')}
                placeholder={t('market.add.gitAddress')}
                value={git.url}
                onChange={(event) => {
                  resetPreview()
                  setGit({ ...git, url: event.target.value })
                }}
              />
              <div className="mkt-2">
                <ValueField
                  optional
                  label={t('market.add.gitRef')}
                  value={git.ref}
                  onChange={(event) => {
                    resetPreview()
                    setGit({ ...git, ref: event.target.value })
                  }}
                />
                <ValueField
                  optional
                  label={t('market.add.gitFolder')}
                  value={git.path}
                  onChange={(event) => {
                    resetPreview()
                    setGit({ ...git, path: event.target.value })
                  }}
                />
              </div>
              <MarketDialogError>{gitError}</MarketDialogError>
            </>
          )}
          {tab === 'local' && (
            <Folder
              of={folder}
              onPickWebTheme={onPickWebTheme}
              onPickWebWorkflow={onPickWebWorkflow}
              close={close}
            />
          )}
          {tab === 'mcp' && <Server of={server} />}
        </MarketDialogBody>
        {tab === 'git' && (
          <MarketDialogFoot>
            {cancel}
            <MarketButton look="main" type="submit" busy={looking} disabled={!git.url.trim()}>
              {t('market.add.gitPreview')}
            </MarketButton>
          </MarketDialogFoot>
        )}
        {tab === 'github' && (
          <MarketDialogFoot start={repository.result && <em>{t('market.add.unchecked')}</em>}>
            {cancel}
            {install(repository, (list) => {
              close()
              onInstallGithubItems(list, repository.result!.canonicalUrl)
            })}
          </MarketDialogFoot>
        )}
        {tab === 'local' && (
          <MarketDialogFoot>
            {cancel}
            {install(folder, (list) => {
              folder.keep()
              close()
              onInstallLocalItems(list)
            })}
          </MarketDialogFoot>
        )}
        {tab === 'mcp' && (
          <MarketDialogFoot>
            {cancel}
            <MarketButton look="main" type="submit" busy={server.busy}>
              {t('market.nav.add')}
            </MarketButton>
          </MarketDialogFoot>
        )}
      </form>
    </>
  )
}

function Repository({ of }: { of: ReturnType<typeof useRepository> }) {
  const { t } = useTranslation('marketplace')
  const { result } = of
  return (
    <>
      <div className="mkt-look">
        <ValueField
          autoFocus
          label={t('market.add.repository')}
          placeholder={t('market.add.repositoryPlaceholder')}
          value={of.address}
          onChange={(event) => of.type(event.target.value)}
        />
        <MarketButton
          type="submit"
          look={result ? undefined : 'main'}
          busy={of.looking}
          aria-label={t('market.add.look')}
        >
          {!of.looking && t('market.add.look')}
        </MarketButton>
      </div>
      <MarketDialogError>{of.error}</MarketDialogError>
      {result && result.items.length > 0 && (
        <FoundItems
          items={result.items}
          at={[result.ref, result.commit?.slice(0, 7)].filter(Boolean).join(' · ')}
          chosen={of.chosen}
          onChoose={of.choose}
        />
      )}
    </>
  )
}

function Folder({
  of,
  close,
  onPickWebTheme,
  onPickWebWorkflow,
}: {
  of: ReturnType<typeof useFolder>
  close: () => void
  onPickWebTheme?: () => void
  onPickWebWorkflow?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { api, hostId } = useHostScope()
  const [over, setOver] = useState(false)
  // Only a file of this computer can be dropped; another one is asked for a folder of its own.
  const here = !isWeb && hostId === null
  const drop = (event: DragEvent) => {
    event.preventDefault()
    event.stopPropagation()
    setOver(false)
    const [file] = event.dataTransfer.files
    if (!file) return
    const path = api.dialogs.droppedPath(file)
    if (path) void of.look(path)
    else of.setError(t('market.add.files'))
  }
  const button = (label: string, run: () => void) => (
    <MarketButton key={label} busy={of.looking} onClick={run}>
      {label}
    </MarketButton>
  )
  const web = (label: string, run: (() => void) | undefined) =>
    run &&
    button(label, () => {
      close()
      run()
    })
  const folder = () => void of.pick(() => api.dialogs.openProject())
  const file = () => void of.pick(() => api.dialogs.chooseExtensionFile())
  const said = of.result
    ? homeShort(of.result.path)
    : t(here ? 'market.add.drop' : isWeb ? 'market.add.pickFile' : 'market.add.pickFolder')
  return (
    <>
      <div
        className="mkt-drop"
        data-over={over || undefined}
        {...(here && {
          onDragOver: (event: DragEvent) => {
            event.preventDefault()
            event.stopPropagation()
            setOver(true)
          },
          onDragLeave: () => setOver(false),
          onDrop: drop,
        })}
      >
        <Icon icon={FolderOpenIcon} size={22} />
        <span>{said}</span>
        <div>
          {isWeb ? (
            <>
              {web(t('market.add.chooseTheme'), onPickWebTheme)}
              {web(t('market.add.chooseWorkflow'), onPickWebWorkflow)}
            </>
          ) : here && !isMac ? (
            <>
              {button(t('market.add.chooseFolder'), folder)}
              {button(t('market.add.chooseFile'), file)}
            </>
          ) : (
            // The dialog of macOS takes a folder and a file alike.
            button(t('market.add.choose'), here ? file : folder)
          )}
        </div>
      </div>
      <MarketDialogError>{of.error}</MarketDialogError>
      {of.result && of.result.items.length > 0 && (
        <FoundItems
          items={of.result.items}
          at={homeShort(of.result.path)}
          chosen={of.chosen}
          developed
          onChoose={of.choose}
        />
      )}
    </>
  )
}

function Server({ of: { address, name, key, failed } }: { of: ReturnType<typeof useServerForm> }) {
  const { t } = useTranslation('marketplace')
  return (
    <>
      <ValueField
        autoFocus
        label={t('market.add.address')}
        placeholder={t('market.add.addressPlaceholder')}
        value={address.value}
        error={address.error}
        onChange={(event) => address.set(event.target.value)}
      />
      <div className="mkt-2">
        <ValueField
          label={t('market.add.name')}
          placeholder={name.found}
          value={name.value}
          error={name.error}
          onChange={(event) => name.set(event.target.value)}
        />
        <ValueField
          secret
          optional
          label={t('market.add.key')}
          placeholder={key.own ? t('market.add.keyOwn') : key.command ? 'API_KEY=' : undefined}
          disabled={key.own}
          value={key.own ? '' : key.value}
          error={key.error}
          onChange={(event) => key.set(event.target.value)}
        />
      </div>
      <p>{t('market.add.keyLine')}</p>
      <MarketDialogError>{failed}</MarketDialogError>
    </>
  )
}
