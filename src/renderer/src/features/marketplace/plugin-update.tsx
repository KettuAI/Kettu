// The dialog of a plugin update that asks for more than the installed version may do: what is new,
// what changed, and the ways on.

import { useState } from 'react'
import {
  ArrowDown01Icon,
  ComputerTerminal01Icon,
  InformationCircleIcon,
  PlugSocketIcon,
  Shield01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { Icon } from '@renderer/components/affect/app-shell'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import {
  DialogPart,
  MarketDialog,
  MarketDialogBody,
  MarketDialogError,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton, Tray } from './market-ui'
import { usePeople } from './people-data'
import { applyHeldUpdate, declineHeldUpdate } from './plugin-actions'
import { AllowanceLines } from './plugin-allowances'
import { Group, Line, PermissionLine, RiskTag } from './plugin-lines'
import {
  holdsProgram,
  holdsProgramOnly,
  permissionRows,
  pluginTitle,
  updateVersion,
  SCRIPT_ICON,
} from './plugin-model'
import { kettuPluginSubject } from './tile-art'
import { ItemTile } from './tiles'

/** The permissions an update would have that the installed version does not, and the rest. */
function updateSplit(plugin: InstalledKettuPlugin): { added: string[]; unchanged: string[] } {
  const held = plugin.held
  const added = held?.permissions ?? []
  const declared = held?.declared ?? [...plugin.contents.permissions, ...added]
  return { added, unchanged: declared.filter((permission) => !added.includes(permission)) }
}

/** What the publisher wrote for a version, where the Marketplace has it. */
function useVersionNotes(plugin: InstalledKettuPlugin, version: string | null): string | null {
  const { source } = plugin
  const history = usePeople(
    source.kind === 'kettu' && version ? { do: 'history', listing: source.id } : null,
  )
  return history.data?.versions.find((each) => each.version === version)?.notes.trim() || null
}

/** Asks about an update that asks for more: only what is new, with the rest folded away. */
export function PluginUpdateDialog({
  plugin,
  open,
  onOpenChange,
}: {
  plugin: InstalledKettuPlugin
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [busy, setBusy] = useState(false)
  if (!plugin.held) return null
  return (
    <MarketDialog
      surface="plugin-consent"
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next)
      }}
    >
      <UpdateForm current={plugin} onBusy={setBusy} onDone={() => onOpenChange(false)} />
    </MarketDialog>
  )
}

function UpdateForm({
  current,
  onBusy,
  onDone,
}: {
  current: InstalledKettuPlugin
  onBusy: (busy: boolean) => void
  onDone: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  // MarketDialog mounts a new form on every open. Never swap in a new Git grant mid-review.
  const [opened] = useState(current)
  const plugin = opened.source.kind === 'git' ? opened : current
  const held = plugin.held!
  const changed = plugin.id !== current.id || held.revision !== current.held?.revision
  const [busy, setBusy] = useState<'apply' | 'skip' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [shown, setShown] = useState(false)
  const notes = useVersionNotes(plugin, held.version)
  const version = updateVersion(plugin, held)
  const name = pluginTitle(plugin.contents, currentLocale())
  const { added, unchanged } = updateSplit(plugin)
  const addedRows = permissionRows(added)
  const unchangedRows = permissionRows(unchanged)
  const nowScript = held.script && plugin.contents.script === null
  const servers = held.servers ?? []
  // The other form of `native` is one of Kettu's own plugins.
  const program = holdsProgram(plugin)
  const native = held.native === true && !program
  const onlyPermissions = !nowScript && servers.length === 0 && !native && !program
  const nothing = onlyPermissions && addedRows.length === 0 && !held.allows?.length
  const run = async (which: 'apply' | 'skip') => {
    if (changed) return
    setBusy(which)
    onBusy(true)
    setError(null)
    try {
      if (which === 'apply') await applyHeldUpdate(scope, plugin)
      else await declineHeldUpdate(scope, plugin)
      onDone()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(null)
      onBusy(false)
    }
  }
  return (
    <>
      <MarketDialogHead
        tile={
          <ItemTile
            subject={kettuPluginSubject({
              name: plugin.contents.name,
              icon: plugin.contents.icon,
            })}
          />
        }
        title={
          version
            ? t('market.update.title', { name, version })
            : t('plugin.update.titleNoVersion', { name })
        }
        line={
          holdsProgramOnly(plugin)
            ? t('plugin.update.lineProgramNoVersion')
            : onlyPermissions && addedRows.length === 1
              ? t('market.item.morePermission')
              : t('plugin.update.lineNoVersion')
        }
      />
      <MarketDialogBody>
        <Group
          heading={
            onlyPermissions && !held.allows?.length
              ? t('market.update.newPermission')
              : t('plugin.update.newInNoVersion')
          }
        >
          {nowScript && (
            <Line
              icon={SCRIPT_ICON}
              title={t('plugin.update.nowScript')}
              note={t('plugin.script.heading')}
            />
          )}
          {servers.map((server) => {
            const url = server.type === 'stdio' ? null : URL.parse(server.runs)
            const risk = server.type === 'stdio' ? 'high' : undefined
            return (
              <Line
                key={`server:${server.name}`}
                icon={PlugSocketIcon}
                risk={risk}
                tag={risk && <RiskTag risk={risk} />}
                title={t(
                  server.change === 'changed'
                    ? 'plugin.update.changedServer'
                    : 'plugin.update.addedServer',
                  { name: server.name },
                )}
                note={
                  url
                    ? t('plugin.holds.connectsTo', { host: url.host })
                    : t('plugin.holds.runs', { command: server.runs })
                }
              />
            )
          })}
          {native && (
            <Line
              icon={Shield01Icon}
              risk="high"
              tag={<RiskTag risk="high" />}
              title={t('plugin.update.native')}
              note={t('plugin.update.nativeNote')}
            />
          )}
          {program && (
            <Line
              icon={ComputerTerminal01Icon}
              risk="high"
              tag={<RiskTag risk="high" />}
              title={t('plugin.update.program')}
              note={t('plugin.update.programNote')}
            />
          )}
          <AllowanceLines allows={held.allows} added />
          {addedRows.map((row) => (
            <PermissionLine key={row.permission} row={row} />
          ))}
          {nothing && (
            <Line icon={InformationCircleIcon} title={t('plugin.script.noPermissions')} />
          )}
        </Group>
        {notes && (
          <DialogPart label={t('market.update.changes')}>
            <p className="mkt-words" data-selectable="">
              {notes}
            </p>
          </DialogPart>
        )}
        {unchangedRows.length > 0 && (
          <div>
            <button
              type="button"
              className="mkt-fold"
              aria-expanded={shown}
              onClick={() => setShown(!shown)}
            >
              {t('plugin.update.unchanged')}
              <i>{unchangedRows.length}</i>
              <Icon icon={ArrowDown01Icon} size={13} />
            </button>
            {shown && (
              <Tray>
                {unchangedRows.map((row) => (
                  <PermissionLine key={row.permission} row={row} />
                ))}
              </Tray>
            )}
          </div>
        )}
        <MarketDialogError>{changed ? t('plugin.update.gitChanged') : error}</MarketDialogError>
      </MarketDialogBody>
      <MarketDialogFoot
        start={
          <MarketButton
            look="quiet"
            busy={busy === 'skip'}
            disabled={changed || busy !== null}
            onClick={() => void run('skip')}
          >
            {t('market.update.skip')}
          </MarketButton>
        }
      >
        <MarketButton disabled={busy !== null} onClick={onDone}>
          {t('market.update.later')}
        </MarketButton>
        <MarketButton
          look="main"
          deed="warn"
          busy={busy === 'apply'}
          disabled={changed || busy !== null}
          onClick={() => void run('apply')}
        >
          {t('market.do.update')}
        </MarketButton>
      </MarketDialogFoot>
    </>
  )
}
