// The models of one provider: which are in the menus, what happens with new ones, and what to do
// about those the provider no longer has.

import { useState } from 'react'
import { Add01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { MODEL_EDIT_FIELDS } from '@shared/model-edits'
import {
  applyProviderModelDelete,
  applyProviderModelToggle,
  applyProviderModelUpsert,
  applyProviderModelsBatchSet,
} from '@shared/provider-mutation-queue'
import { providerNewModels, seriesSuccessor } from '@shared/provider-new-models'
import {
  PROVIDER_NEW_MODELS,
  type ModelProvider,
  type ProviderModel,
  type ProviderPreset,
} from '@shared/providers'
import { Icon } from '@renderer/components/affect/app-shell'
import { useRefresh } from '@renderer/components/refresh'
import { RefreshIcon } from '@renderer/components/refresh-icon'
import { mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useNow } from '@renderer/lib/use-now'
import type { ProvidersScopeActions } from '@renderer/stores/providers'
import { SetButton, SettingSelect } from '../controls'
import { enabledModelsCount } from './helpers'
import { ModelDialog, type ModelDialogTarget } from './model-dialog'
import { ModelFactsMenu } from './model-facts-menu'
import { ModelMakerPicker } from './model-maker-picker'

const JUST_NOW_MS = 60_000

/** `model` as the preset or the provider describes it, without the user's edits. */
function unedited(model: ProviderModel, preset: ProviderPreset | null): ProviderModel {
  const known = preset?.models.find((item) => item.id === model.id)
  const { id, enabled, source } = model
  const edits = Object.fromEntries(MODEL_EDIT_FIELDS.map((field) => [field, false]))
  return known
    ? { ...known, enabled, source: 'preset', edits }
    : { id, enabled, source, contextWindow: null, price: null, edits }
}

function GoneRow({
  provider,
  onReplace,
}: {
  provider: ModelProvider
  onReplace: (goneIds: readonly string[], successorId: string | null) => void
}) {
  const { t } = useTranslation('settings')
  const gone = provider.models.filter((model) => model.enabled && model.missingUpstream)
  if (gone.length === 0) return null
  const [first] = gone
  const listed = provider.models.filter((model) => !model.missingUpstream)
  const successorId =
    gone.length === 1
      ? seriesSuccessor(
          first!.id,
          listed.map((model) => model.id),
        )
      : null
  const successor = listed.find((model) => model.id === successorId)
  return (
    <div className="kmp-models__foot">
      <span>
        {gone.length === 1
          ? t('providers.models.goneNamed', { model: first!.name || first!.id })
          : t('providers.models.goneCount', { count: gone.length })}
        <small>{t('providers.models.goneHint')}</small>
      </span>
      <SetButton
        size="sm"
        onClick={() =>
          onReplace(
            gone.map((model) => model.id),
            successorId,
          )
        }
      >
        {successor
          ? t('providers.models.replaceWith', { model: successor.name || successor.id })
          : t('providers.models.takeOut')}
      </SetButton>
    </div>
  )
}

function NewModelsRow({
  provider,
  onChange,
}: {
  provider: ModelProvider
  onChange: (policy: (typeof PROVIDER_NEW_MODELS)[number]) => void
}) {
  const { t } = useTranslation('settings')
  const policy = providerNewModels(provider)
  return (
    <div className="kmp-models__foot">
      <span>
        {t('providers.newModels.title')}
        <small>{t(`providers.newModels.${policy}Hint`)}</small>
      </span>
      <SettingSelect
        label={t('providers.newModels.title')}
        value={policy}
        className="w-auto"
        options={PROVIDER_NEW_MODELS.map((value) => ({
          value,
          label: t(`providers.newModels.${value}`),
        }))}
        onChange={onChange}
      />
    </div>
  )
}

export function ProviderModelsSection({
  provider,
  preset,
  currency,
  actions,
  onError,
}: {
  provider: ModelProvider
  preset: ProviderPreset | null
  currency: string
  actions: ProvidersScopeActions
  onError: (message: string | null) => void
}) {
  const { t } = useTranslation('settings')
  const now = useNow()
  const { run, phase } = useRefresh()
  const [dialogOpen, setDialogOpen] = useState(false)
  const [target, setTarget] = useState<ModelDialogTarget>({ model: null })

  const guard = (action: Promise<unknown>) => {
    onError(null)
    void action.catch((e: unknown) => onError(errorMessage(e)))
  }
  const change = (transform: (models: readonly ProviderModel[]) => ProviderModel[]) =>
    actions.updateProviderModels(provider.id, transform, provider)
  const readAgain = async () => {
    const { failedIds } = await actions.refreshModels({ providerIds: [provider.id], force: true })
    if (failedIds?.includes(provider.id)) throw new Error(t('providers.models.refreshFailed'))
  }
  const openDialog = (next: ModelDialogTarget) => {
    setTarget(next)
    setDialogOpen(true)
  }

  const checkedAt = provider.modelsCheckedAt ?? null
  const updated =
    phase === 'turning'
      ? t('providers.models.updating')
      : checkedAt === null
        ? t('providers.models.update')
        : now - checkedAt < JUST_NOW_MS
          ? t('providers.models.updatedNow')
          : t('providers.models.updatedAgo', { ago: mediumAgo(checkedAt, now) })

  return (
    <section className="kmp-sec" aria-label={t('providers.detail.models.group')}>
      <div className="kmp-sec__h">
        <h2>
          {t('providers.detail.models.group')}
          <small>
            {t('providers.models.inMenuCount', {
              selected: enabledModelsCount(provider.models),
              total: provider.models.length,
            })}
          </small>
        </h2>
        <span className="kmp-sec__act">
          <SetButton
            variant="ghost"
            size="sm"
            title={t('providers.models.update')}
            icon={<RefreshIcon phase={phase} className="size-3.5" />}
            onClick={() => guard(run(readAgain))}
          >
            {updated}
          </SetButton>
          <SetButton
            variant="ghost"
            size="sm"
            icon={<Icon icon={Add01Icon} size={14} />}
            onClick={() => openDialog({ model: null })}
          >
            {t('providers.detail.models.addId')}
          </SetButton>
          <ModelFactsMenu />
        </span>
      </div>
      <div className="kmp-card">
        <ModelMakerPicker
          models={provider.models}
          onToggle={(id, enabled) =>
            guard(change((models) => applyProviderModelToggle(models, id, enabled)))
          }
          onSetMany={(ids, enabled) =>
            guard(change((models) => applyProviderModelsBatchSet(models, ids, enabled)))
          }
          onEdit={(model) => openDialog({ model })}
          onAddId={(id) => openDialog({ model: null, id })}
        >
          <GoneRow
            provider={provider}
            onReplace={(goneIds, successorId) =>
              guard(
                change((models) => {
                  const without = applyProviderModelsBatchSet(models, goneIds, false)
                  return successorId
                    ? applyProviderModelToggle(without, successorId, true)
                    : without
                }),
              )
            }
          />
          {provider.models.length > 0 && (
            <NewModelsRow
              provider={provider}
              onChange={(newModels) => guard(actions.updateProvider(provider.id, { newModels }))}
            />
          )}
        </ModelMakerPicker>
      </div>
      <ModelDialog
        open={dialogOpen}
        target={target}
        models={provider.models}
        defaultCurrency={currency}
        onOpenChange={setDialogOpen}
        onEditTaken={(model) => setTarget({ model })}
        onSave={async (model) => {
          if (target.model) await change((models) => applyProviderModelUpsert(models, model))
          else {
            await actions.addProviderModel(provider, model).catch(async (e: unknown) => {
              // Shows the model that has the id by now, if that is why it failed.
              await actions.refresh().catch(() => {})
              throw e
            })
          }
          if (model.contextWindow === null) void readAgain().catch(() => {})
        }}
        onDelete={async (id) => {
          await change((models) => applyProviderModelDelete(models, id))
        }}
        onRestore={async (model) => {
          await change((models) => applyProviderModelUpsert(models, unedited(model, preset)))
          void readAgain().catch(() => {})
        }}
      />
    </section>
  )
}
