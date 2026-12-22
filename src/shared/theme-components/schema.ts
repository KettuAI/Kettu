// What a component gives its template: fields, actions and parts. One description is used to check
// templates, to type the data a client passes in, and to write the reference for theme authors.

export type FieldType =
  | 'text'
  | 'number'
  | 'flag'
  | 'texts'
  | 'numbers'
  | { readonly group: Fields }
  | { readonly list: Fields }

export interface Field {
  readonly type: FieldType
  /** For the reference, in English. */
  readonly about: string
  /** Missing when there is nothing to say, such as limits an agent does not report. */
  readonly optional?: boolean
}
export type Fields = { readonly [name: string]: Field }

export const text = <const A extends string>(about: A) => ({ type: 'text', about }) as const
export const number = <const A extends string>(about: A) => ({ type: 'number', about }) as const
export const flag = <const A extends string>(about: A) => ({ type: 'flag', about }) as const
export const texts = <const A extends string>(about: A) => ({ type: 'texts', about }) as const
export const numbers = <const A extends string>(about: A) => ({ type: 'numbers', about }) as const
export const group = <const F extends Fields>(about: string, fields: F) =>
  ({ type: { group: fields }, about }) as const
export const list = <const F extends Fields>(about: string, fields: F) =>
  ({ type: { list: fields }, about }) as const
export const optional = <const F extends Field>(field: F) => ({ ...field, optional: true }) as const

type ValueOf<T> = T extends 'text'
  ? string
  : T extends 'number'
    ? number
    : T extends 'flag'
      ? boolean
      : T extends 'texts'
        ? readonly string[]
        : T extends 'numbers'
          ? readonly number[]
          : T extends { readonly group: infer F extends Fields }
            ? DataOf<F>
            : T extends { readonly list: infer F extends Fields }
              ? readonly DataOf<F>[]
              : never

/** The data a component's fields describe. */
export type DataOf<F extends Fields> = {
  readonly [K in keyof F as F[K] extends { optional: true } ? never : K]: ValueOf<F[K]['type']>
} & {
  readonly [K in keyof F as F[K] extends { optional: true } ? K : never]?: ValueOf<F[K]['type']>
}

/** Where a component may sit, and what `layout` may change about it. */
export interface ComponentLayout {
  /** Places by name, Kettu's own first. */
  readonly at?: readonly string[]
  /** Its entries by id, for `order`, `hide` and `hover`. */
  readonly items?: readonly string[]
  /** Whether plugins and users add entries, so ids beyond `items` are fine. */
  readonly open?: boolean
  /** Whether it can be left out altogether. */
  readonly hideable?: boolean
}

export interface ComponentSpec {
  /** For the reference, in English: what it is and where it shows. */
  readonly about: string
  readonly fields: Fields
  /** Name to what it does. */
  readonly actions?: Readonly<Record<string, string>>
  /** Pieces Kettu draws and the template places. */
  readonly parts?: Readonly<Record<string, string>>
  readonly layout?: ComponentLayout
  /** Asks the user to trust something: its words and buttons always come from Kettu. */
  readonly trust?: boolean
}

/** Fields every component has. */
export const COMMON_FIELDS = {
  lang: text('Language of the interface, such as `en` or `zh-CN`'),
  mode: text('`light` or `dark`'),
} satisfies Fields
