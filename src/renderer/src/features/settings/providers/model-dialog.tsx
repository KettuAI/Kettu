// Adds a model by its id, or edits what the menus and the lists say about one.

import { useId, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import {
  MODEL_REASONING_LEVELS,
  type ModelPrice,
  type ModelReasoningLevel,
  type ProviderModel,
} from '@shared/providers'
import { isFieldEdited } from '@shared/model-edits'
import { withEditedPrice } from '@shared/provider-price'
import { Dialog } from '@renderer/components/ui/dialog'
import { errorMessage } from '@renderer/lib/host'
import { ControlError, SetButton, SettingSelect, SettingSwitch } from '../controls'
import {
  DIALOG_FIELD,
  DIALOG_MONO_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from '../settings-dialog'
import { CONTEXT_WINDOW_PRESETS, formatContextWindow } from './helpers'

const AUTO = 'auto'
const CUSTOM = 'custom'
const MIN_CONTEXT = 1000

const LEVELS: readonly ModelReasoningLevel[] = MODEL_REASONING_LEVELS.filter(
  (level) => level !== 'none',
)

export interface ModelDialogTarget {
  /** Null adds one. */
  model: ProviderModel | null
  /** The id to start with when adding, such as what was searched for. */
  id?: string
}

export interface ModelDialogProps {
  target: ModelDialogTarget
  open: boolean
  /** The provider's models now, whose ids cannot be added again. */
  models: readonly ProviderModel[]
  defaultCurrency: string
  onOpenChange: (open: boolean) => void
  onSave: (model: ProviderModel) => Promise<void>
  /** Opens the model that has the id the user wants to add. */
  onEditTaken: (model: ProviderModel) => void
  onDelete: (modelId: string) => Promise<void>
  /** Drops the user's edits of a model the provider describes. */
  onRestore: (model: ProviderModel) => Promise<void>
}

/** The context length the user chose, or null while it follows the provider or public data. */
function chosenContext(model: ProviderModel | null): number | null {
  if (!model || model.contextWindow === null || model.contextFilled) return null
  if (isFieldEdited(model, 'contextWindow')) return model.contextWindow
  // Nothing tells where the length of a model nobody marked comes from.
  return model.source === 'custom' && !model.userModified && !model.edits
    ? model.contextWindow
    : null
}

/** A price field's number; an empty one counts as 0, anything else as invalid. */
function parsePrice(text: string): number | null {
  const value = text.trim() === '' ? 0 : Number(text.trim())
  return Number.isFinite(value) && value >= 0 ? value : null
}

function ModelForm({
  target,
  models,
  defaultCurrency,
  onOpenChange,
  onSave,
  onEditTaken,
  onDelete,
  onRestore,
}: Omit<ModelDialogProps, 'open'>) {
  const { t } = useTranslation(['settings', 'common'])
  const { model } = target
  const ids = { name: useId(), id: useId(), context: useId(), input: useId(), output: useId() }

  const context = chosenContext(model)
  const [name, setName] = useState(model?.name ?? '')
  const [modelId, setModelId] = useState(model?.id ?? target.id ?? '')
  const [contextChoice, setContextChoice] = useState(
    context === null ? AUTO : CONTEXT_WINDOW_PRESETS.includes(context) ? String(context) : CUSTOM,
  )
  const [customContext, setCustomContext] = useState(context === null ? '' : String(context))
  const [reasoning, setReasoning] = useState(model?.reasoning === true)
  const [levels, setLevels] = useState<readonly ModelReasoningLevel[]>(model?.reasoningLevels ?? [])
  const [input, setInput] = useState(model?.price ? String(model.price.input) : '')
  const [output, setOutput] = useState(model?.price ? String(model.price.output) : '')
  const [currency, setCurrency] = useState(model?.price?.currency?.trim() || defaultCurrency)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const contextWindow =
    contextChoice === AUTO
      ? null
      : Math.round(Number(contextChoice === CUSTOM ? customContext.trim() : contextChoice))
  const contextValid =
    contextWindow === null || (Number.isFinite(contextWindow) && contextWindow >= MIN_CONTEXT)
  const priced = input.trim() !== '' || output.trim() !== ''
  const inputPrice = parsePrice(input)
  const outputPrice = parsePrice(output)
  // The model being saved is in the list itself from the moment it is sent.
  const taken =
    model || busy || done ? undefined : models.find((item) => item.id === modelId.trim())
  const canSubmit =
    !busy &&
    !taken &&
    modelId.trim() !== '' &&
    contextValid &&
    inputPrice !== null &&
    outputPrice !== null

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await action()
      setDone(true)
      onOpenChange(false)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const edited = (): ProviderModel => {
    const next: ProviderModel = {
      ...(model ?? { enabled: true, source: 'custom' as const }),
      id: modelId.trim(),
      contextWindow,
      reasoning,
      price: model?.price ?? null,
      userModified: true,
    }
    // Left off where nobody said whether it reasons, it still is not known.
    if (!reasoning && model && model.reasoning === undefined) delete next.reasoning
    if (name.trim()) next.name = name.trim()
    else delete next.name
    // Automatic before and after: what is known by now stays.
    if (contextWindow === null && model && context === null) {
      next.contextWindow = model.contextWindow
    } else {
      delete next.contextFilled
      delete next.codexKeepsWindow
      // The host sees no change where the length is fixed at what the provider says now.
      if (contextWindow !== context) {
        next.edits = { ...model?.edits, contextWindow: contextWindow !== null }
      }
    }
    if (reasoning && levels.length > 0) next.reasoningLevels = levels
    else delete next.reasoningLevels
    const price: ModelPrice | null = priced
      ? {
          ...(model?.price ?? {}),
          input: inputPrice ?? 0,
          output: outputPrice ?? 0,
          currency,
        }
      : null
    return withEditedPrice(next, price)
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (canSubmit) void run(() => onSave(edited()))
  }

  const automatic = model && context === null ? model.contextWindow : null
  // One number beside Automatic would be wrong for one agent or the other.
  const codexDiffers = automatic !== null && model?.codexKeepsWindow === true
  const contextOptions = [
    {
      value: AUTO,
      label: t('providers.dialogs.contextAuto'),
      ...(automatic && !codexDiffers ? { meta: formatContextWindow(automatic) } : {}),
    },
    ...CONTEXT_WINDOW_PRESETS.map((size) => ({
      value: String(size),
      label: formatContextWindow(size),
    })),
    { value: CUSTOM, label: t('providers.list.quickCustom') },
  ]

  const priceField = (
    id: string,
    label: string,
    value: string,
    valid: boolean,
    onChange: (value: string) => void,
  ) => (
    <SettingsField label={label} htmlFor={id}>
      <input
        id={id}
        inputMode="decimal"
        className={DIALOG_MONO_FIELD}
        value={value}
        aria-invalid={!valid}
        placeholder={t('providers.dialogs.pricePlaceholder')}
        onChange={(event) => onChange(event.target.value)}
      />
    </SettingsField>
  )

  return (
    <form onSubmit={submit}>
      <SettingsDialogBody>
        <SettingsField
          label={t('providers.dialogs.modelIdLabel')}
          htmlFor={ids.id}
          hint={
            taken && (
              <span className="kmp-taken" role="status">
                {t('providers.dialogs.modelIdTaken', { name: taken.name || taken.id })}
                <button type="button" className="kmp-link" onClick={() => onEditTaken(taken)}>
                  {t('providers.dialogs.editTakenModel')}
                </button>
              </span>
            )
          }
        >
          <input
            id={ids.id}
            className={DIALOG_MONO_FIELD}
            value={modelId}
            readOnly={model !== null}
            aria-invalid={taken !== undefined}
            autoFocus={model === null}
            spellCheck={false}
            placeholder={t('providers.dialogs.modelIdPlaceholder')}
            onChange={(event) => setModelId(event.target.value)}
          />
        </SettingsField>
        <SettingsField label={t('providers.dialogs.modelNameLabel')} htmlFor={ids.name}>
          <input
            id={ids.name}
            className={DIALOG_FIELD}
            value={name}
            maxLength={120}
            placeholder={modelId.trim() || t('providers.dialogs.pricePlaceholder')}
            onChange={(event) => setName(event.target.value)}
          />
        </SettingsField>
        <div className="kmp-row2">
          <SettingsField
            label={t('providers.dialogs.contextLengthLabel')}
            hint={
              codexDiffers &&
              contextChoice === AUTO &&
              t('providers.dialogs.contextCodexHint', { size: formatContextWindow(automatic) })
            }
          >
            <SettingSelect
              label={t('providers.dialogs.contextLengthLabel')}
              value={contextChoice}
              fullWidth
              options={contextOptions}
              onChange={setContextChoice}
            />
          </SettingsField>
          <SettingsField label={t('providers.dialogs.currencyLabel')}>
            <SettingSelect
              label={t('providers.dialogs.currencyLabel')}
              value={currency}
              fullWidth
              options={[
                { value: 'CNY', label: 'CNY (¥)' },
                { value: 'USD', label: 'USD ($)' },
              ]}
              onChange={setCurrency}
            />
          </SettingsField>
        </div>
        {contextChoice === CUSTOM && (
          <SettingsField label={t('providers.dialogs.contextTokensLabel')} htmlFor={ids.context}>
            <input
              id={ids.context}
              inputMode="numeric"
              className={DIALOG_MONO_FIELD}
              value={customContext}
              aria-invalid={!contextValid}
              placeholder="128000"
              onChange={(event) => setCustomContext(event.target.value)}
            />
          </SettingsField>
        )}
        <div className="kmp-row2">
          {priceField(
            ids.input,
            t('providers.dialogs.inputPriceLabel'),
            input,
            inputPrice !== null,
            setInput,
          )}
          {priceField(
            ids.output,
            t('providers.dialogs.outputPriceLabel'),
            output,
            outputPrice !== null,
            setOutput,
          )}
        </div>
        <SettingsField label={t('providers.dialogs.reasoningLabel')}>
          <div>
            <SettingSwitch
              label={t('providers.dialogs.reasoningLabel')}
              checked={reasoning}
              onChange={setReasoning}
            />
          </div>
        </SettingsField>
        {reasoning && (
          <SettingsField
            label={t('providers.dialogs.reasoningLevelsLabel')}
            hint={t('providers.dialogs.reasoningLevelsHint')}
          >
            <div className="kmp-levels">
              {LEVELS.map((level) => (
                <button
                  key={level}
                  type="button"
                  className="kmp-chip"
                  aria-pressed={levels.includes(level)}
                  onClick={() =>
                    setLevels(
                      LEVELS.filter((item) =>
                        item === level ? !levels.includes(item) : levels.includes(item),
                      ),
                    )
                  }
                >
                  {level}
                </button>
              ))}
            </div>
          </SettingsField>
        )}
        <ControlError error={taken ? null : error} wrap />
      </SettingsDialogBody>
      <SettingsDialogFooter
        start={
          model?.source === 'custom' || (model?.source === 'synced' && model.missingUpstream) ? (
            <SetButton
              variant="ghost"
              disabled={busy}
              onClick={() => void run(() => onDelete(model.id))}
            >
              {t('providers.dialogs.deleteModel')}
            </SetButton>
          ) : model?.userModified ? (
            <SetButton
              variant="ghost"
              disabled={busy}
              onClick={() => void run(() => onRestore(model))}
            >
              {t('providers.dialogs.restoreModel')}
            </SetButton>
          ) : undefined
        }
      >
        <SetButton onClick={() => onOpenChange(false)} disabled={busy}>
          {t('common:actions.cancel')}
        </SetButton>
        <SetButton type="submit" variant="primary" loading={busy} disabled={!canSubmit}>
          {t('providers.dialogs.save')}
        </SetButton>
      </SettingsDialogFooter>
    </form>
  )
}

export function ModelDialog({ open, target, onOpenChange, ...form }: ModelDialogProps) {
  const { t } = useTranslation('settings')
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent>
        <SettingsDialogHeader
          title={t(target.model ? 'providers.dialogs.editModel' : 'providers.dialogs.addModel')}
        />
        <ModelForm
          key={target.model?.id ?? ''}
          target={target}
          onOpenChange={onOpenChange}
          {...form}
        />
      </SettingsDialogContent>
    </Dialog>
  )
}
