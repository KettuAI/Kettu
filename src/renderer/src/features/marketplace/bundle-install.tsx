// An MCP bundle's Install and Update: the host downloads, checks and stages it first, then the
// dialog says what it runs and asks for the bundle's values; nothing runs and no setting is
// written until the user confirms. Values for its environment go to the key store, values for
// its arguments to the host, which writes them into the server's command line.

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Delete02Icon, FolderOpenIcon, PackageIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BundleInput, BundlePlan, BundleRef } from '@shared/market-community'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { bytes } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { installServer } from './actions'
import {
  GlyphTile,
  MarketDialog,
  MarketDialogBody,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton, MarketIconButton, Tray, TrayLine } from './market-ui'
import { useHereWord } from './market-numbers'
import { ValueField } from './value-field'
import { warn, commit, cancel } from './bundle-stage'

/** What a bundle's page says of it: its kind, its size or address, and when it is downloaded. */
export function BundleLine({ bundle }: { bundle: BundleRef }) {
  const { t } = useTranslation('marketplace')
  const from = bundle.from === 'url' ? (URL.parse(bundle.url)?.host ?? bundle.url) : null
  return (
    <TrayLine
      icon={PackageIcon}
      title={`${t('bundle.kind')} · ${
        bundle.from === 'upload' ? bytes(bundle.size) : t('bundle.from', { host: from })
      }`}
      line={t('bundle.note')}
    />
  )
}

/** A folder picked in the system's own window, on the computer the app runs on. */
function useFolderChoice(input: BundleInput): ((put: (folder: string) => void) => void) | null {
  const { hostId, api } = useHostScope()
  if (input.type !== 'directory' || hostId !== null) return null
  return (put) =>
    void api.dialogs.openProject().then((folder) => {
      if (folder) put(folder)
    })
}

/**
 * One value of the bundle; one it takes several of has a field each, kept as one line per value as
 * the host reads it.
 */
function BundleField({
  input,
  optional,
  hint,
  value,
  autoFocus,
  onChange,
}: {
  input: BundleInput
  optional: boolean
  hint: string
  value: string
  autoFocus: boolean
  onChange: (value: string) => void
}) {
  const { t } = useTranslation('marketplace')
  const choose = useFolderChoice(input)
  const many = input.multiple && !input.secret
  const rows = many ? value.split('\n') : [value]
  const setRow = (at: number, row: string) =>
    onChange(rows.map((old, i) => (i === at ? row.replace(/[\r\n]/g, '') : old)).join('\n'))
  return (
    <div className="mkt-fields">
      {rows.map((row, i) => (
        <ValueField
          key={i}
          label={i === 0 ? input.title || input.key : null}
          optional={optional}
          secret={input.secret}
          type={input.type === 'number' ? 'number' : 'text'}
          min={input.min}
          max={input.max}
          autoFocus={autoFocus && i === 0}
          aria-label={i === 0 ? undefined : input.title}
          hint={i === rows.length - 1 ? hint : null}
          value={row}
          onChange={(event) => setRow(i, event.target.value)}
          end={
            <>
              {choose && (
                <MarketIconButton
                  icon={FolderOpenIcon}
                  size={15}
                  label={t('bundle.choose')}
                  onClick={() => choose((folder) => setRow(i, folder))}
                />
              )}
              {rows.length > 1 && (
                <MarketIconButton
                  icon={Delete02Icon}
                  size={15}
                  label={t('dialogs.add.remove', { name: row.trim() || input.title })}
                  onClick={() => onChange(rows.filter((_, j) => j !== i).join('\n'))}
                />
              )}
            </>
          }
        />
      ))}
      {many && (
        <button type="button" className="mkt-act" onClick={() => onChange(`${value}\n`)}>
          {t('bundle.addValue')}
        </button>
      )}
    </div>
  )
}

/** What the bundle runs, with a field for each value it asks for, or why it can not be here. */
export function BundleDialog({
  plan,
  tile,
  keptKeys,
  onDone,
  onClose,
}: {
  plan: BundlePlan
  /** The listing's own tile, where it has one. */
  tile?: ReactNode
  /** For an update: the env inputs the key store has a value for, kept when left empty. */
  keptKeys?: readonly string[]
  onDone: (values: Record<string, string>) => void
  onClose: () => void
}) {
  const { t } = useTranslation(['marketplace', 'bots'])
  const { forBot } = useHostScope()
  const here = useHereWord()
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      plan.inputs.flatMap((input) => {
        const value =
          plan.previous?.[input.key] ??
          (input.secret ? undefined : input.default) ??
          // A switch shows off, so off is its value until it is turned on.
          (input.type === 'boolean' ? 'false' : undefined)
        return value === undefined ? [] : [[input.key, value]]
      }),
    ),
  )
  const kept = (input: BundleInput) => !!input.env && !!keptKeys?.includes(input.env)
  const missing = plan.inputs.some(
    (input) => input.required && !values[input.key]?.trim() && !kept(input),
  )
  const set = (key: string, value: string) => setValues((all) => ({ ...all, [key]: value }))
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!missing) onDone(values)
  }
  const head = (title: string) => (
    <MarketDialogHead
      tile={tile ?? <GlyphTile icon={PackageIcon} />}
      title={title}
      line={`${t('kind.mcp')} · ${t('bundle.kind')}`}
    />
  )
  return (
    <MarketDialog
      surface="install"
      width="small"
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      {plan.blocked ? (
        <>
          {head(t('bundle.blockedTitle', { name: plan.name }))}
          <MarketDialogBody>
            <p data-selectable="">{plan.blocked}</p>
          </MarketDialogBody>
          <MarketDialogFoot>
            <MarketButton onClick={onClose}>{t('market.do.close')}</MarketButton>
          </MarketDialogFoot>
        </>
      ) : (
        <form onSubmit={submit}>
          {head(t(keptKeys ? 'bundle.updateTitle' : 'install.title', { name: plan.name }))}
          <MarketDialogBody>
            <div>
              <div className="mkt-box__label">{t('market.get.command')}</div>
              <pre className="mkt-code" data-selectable="">
                {plan.type === 'node' && plan.runs.startsWith('node ')
                  ? `${t('bundle.nodeRuntime')} · ${plan.runs.slice(5)}`
                  : plan.runs}
              </pre>
            </div>
            {plan.inputs.map((input, i) => {
              const hint =
                input.description ||
                t(
                  kept(input)
                    ? 'bundle.keepHint'
                    : input.secret
                      ? 'install.secretHint'
                      : input.multiple
                        ? 'bundle.multipleHint'
                        : 'install.valueHint',
                )
              if (input.type === 'boolean') {
                return (
                  <Tray key={input.key}>
                    <TrayLine icon={null} title={input.title} line={hint}>
                      <SettingSwitch
                        label={input.title}
                        checked={values[input.key] === 'true'}
                        onChange={(on) => set(input.key, on ? 'true' : 'false')}
                      />
                    </TrayLine>
                  </Tray>
                )
              }
              return (
                <BundleField
                  key={input.key}
                  input={input}
                  optional={!input.required || kept(input)}
                  hint={hint}
                  autoFocus={i === 0}
                  value={values[input.key] ?? ''}
                  onChange={(value) => set(input.key, value)}
                />
              )
            })}
            {!keptKeys && (
              <p>
                {forBot
                  ? t('bots:tools.onlyFor', { name: forBot.name })
                  : t('market.connect.forEvery', { computer: here })}
              </p>
            )}
          </MarketDialogBody>
          <MarketDialogFoot>
            <MarketButton onClick={onClose}>{t('market.do.cancel')}</MarketButton>
            <MarketButton
              look="main"
              type="submit"
              deed={keptKeys ? 'new' : 'get'}
              disabled={missing}
            >
              {t(keptKeys ? 'market.do.update' : 'market.do.install')}
            </MarketButton>
          </MarketDialogFoot>
        </form>
      )}
    </MarketDialog>
  )
}

/** The install of a bundle listing chosen elsewhere: staged at once, then reviewed. */
export function BundleInstallFlow({
  id,
  name,
  onDone,
}: {
  id: string
  name: string
  onDone: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [plan, setPlan] = useState<BundlePlan | null>(null)
  const done = useRef(onDone)
  useEffect(() => {
    done.current = onDone
  })
  useEffect(() => {
    let live = true
    scope.request('market.bundlePrepare', { id }).then(
      (staged) => {
        if (live) setPlan(staged)
        else cancel(scope, staged)
      },
      (e: unknown) => {
        if (!live) return
        warn(t('toast.installFailed', { name, error: errorMessage(e) }))
        done.current()
      },
    )
    return () => {
      live = false
    }
  }, [scope, id, name, t])
  if (!plan) return null
  return (
    <BundleDialog
      plan={plan}
      onClose={() => {
        cancel(scope, plan)
        onDone()
      }}
      onDone={(values) => {
        onDone()
        void commit(scope, plan, values).then(
          (made) => made && installServer(scope, made.server, 'all', made.env),
        )
      }}
    />
  )
}

/** The dialog for a server installed from a `.mcpb` file of this computer. */
export function LocalBundleInstallDialog({
  plan,
  onClose,
  onInstalled,
}: {
  plan: BundlePlan | null
  onClose: () => void
  onInstalled?: () => void
}) {
  const scope = useHostScope()
  if (!plan) return null
  return (
    <BundleDialog
      plan={plan}
      onClose={() => {
        cancel(scope, plan)
        onClose()
      }}
      onDone={(values) => {
        onClose()
        void commit(scope, plan, values).then(async (made) => {
          if (!made) return
          await installServer(scope, made.server, 'all', made.env)
          onInstalled?.()
        })
      }}
    />
  )
}
