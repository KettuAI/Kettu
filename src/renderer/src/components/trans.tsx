import type { i18n, Namespace, ParseKeys, TFunction, TOptions, TypeOptions } from 'i18next'
import type * as React from 'react'
import { Trans as RawTrans } from 'react-i18next'

type DefaultNs = TypeOptions['defaultNS']
type TransChild = React.ReactNode | Record<string, unknown>

/**
 * Typed props for `<Trans>` that infer `Ns` and `KPrefix` before checking `i18nKey`.
 *
 * `react-i18next`'s built-in `TransLegacy` signature places `Key extends ParseKeys<Ns>` ahead of
 * `Ns` and eagerly expands `TFunctionReturn` + `InterpolationMap`, which exhausts TypeScript's
 * 8 GB heap during cold renderer checks and breaks namespace inference in `tsgo`.
 */
export interface TransProps<Ns extends Namespace = DefaultNs, KPrefix = undefined> {
  t?: TFunction<Ns, KPrefix>
  ns?: Ns | (Ns extends readonly (infer S extends string)[] ? S : never)
  i18n?: i18n
  i18nKey?:
    | ParseKeys<NoInfer<Ns>, TOptions, NoInfer<KPrefix>>
    | readonly ParseKeys<NoInfer<Ns>, TOptions, NoInfer<KPrefix>>[]
  components?: readonly React.ReactElement[] | { readonly [tagName: string]: React.ReactElement }
  values?: Record<string, unknown>
  count?: number
  context?: string
  defaults?: string
  children?: TransChild | readonly TransChild[]
  parent?: string | React.ComponentType<never> | null
  tOptions?: TOptions
  shouldUnescape?: boolean
}

const UntypedTrans = RawTrans as unknown as React.ComponentType<object>

export function Trans<Ns extends Namespace = DefaultNs, KPrefix = undefined>(
  props: TransProps<Ns, KPrefix>,
): React.ReactElement {
  return <UntypedTrans {...props} />
}
