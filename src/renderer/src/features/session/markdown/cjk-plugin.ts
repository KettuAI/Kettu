import { cjk, type CjkPlugin } from '@streamdown/cjk'
import { defaultRemarkPlugins, type StreamdownProps } from 'streamdown'
import { bindPluginTuple } from './bind-plugin'
import { remarkCjkAutolinkBoundary } from './cjk-autolink'

type RemarkPlugins = NonNullable<StreamdownProps['remarkPlugins']>
type Pluggable = CjkPlugin['remarkPluginsAfter'][number]

interface MicromarkConstruct {
  name?: unknown
}

interface MicromarkExtension {
  text?: Record<number, MicromarkConstruct | readonly MicromarkConstruct[] | null | undefined>
}

interface StubProcessorData {
  micromarkExtensions?: unknown[]
  [key: string]: unknown
}

interface StubProcessor {
  data(key?: string | StubProcessorData, value?: unknown): unknown
}

type RemarkPluginFn = (this: StubProcessor, ...args: unknown[]) => unknown

const STRIKETHROUGH_OPTIONS = { singleTilde: false } as const
const TILDE_CHAR_CODE = 126

function createStubProcessor(): { processor: StubProcessor; getData: () => StubProcessorData } {
  let namespace: StubProcessorData = {}
  const processor: StubProcessor = {
    data(key?: string | StubProcessorData, value?: unknown): unknown {
      if (typeof key === 'string') {
        if (arguments.length === 2) {
          namespace[key] = value
          return processor
        }
        return Object.prototype.hasOwnProperty.call(namespace, key) ? namespace[key] : undefined
      }
      if (key && typeof key === 'object') {
        namespace = key
        return processor
      }
      return namespace
    },
  }
  return { processor, getData: () => namespace }
}

function isTildeStrikethroughConstruct(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false
  if (Array.isArray(entry)) {
    return entry.some(isTildeStrikethroughConstruct)
  }
  return (entry as MicromarkConstruct).name === 'strikethrough'
}

function hasStrikethroughMicromarkExtension(extensions: unknown): boolean {
  if (!Array.isArray(extensions)) return false
  for (const ext of extensions) {
    if (Array.isArray(ext)) {
      if (hasStrikethroughMicromarkExtension(ext)) return true
      continue
    }
    if (!ext || typeof ext !== 'object') continue
    const text = (ext as MicromarkExtension).text
    if (!text || typeof text !== 'object') continue
    if (isTildeStrikethroughConstruct(text[TILDE_CHAR_CODE])) {
      return true
    }
  }
  return false
}

/**
 * Identify remark GFM strikethrough plugins by probing the micromark extension they register on
 * `~` (charCode 126) instead of inspecting `Function.name`, which production minifiers rename.
 */
function isStrikethroughPlugin(plugin: unknown, args: readonly unknown[] = []): boolean {
  if (typeof plugin !== 'function') return false
  const { processor, getData } = createStubProcessor()
  try {
    ;(plugin as RemarkPluginFn).apply(processor, [...args])
  } catch {
    return false
  }
  return hasStrikethroughMicromarkExtension(getData().micromarkExtensions)
}

function withSingleTildeDisabled(plugin: Pluggable): { plugin: Pluggable; matched: boolean } {
  if (isStrikethroughPlugin(plugin)) {
    return {
      plugin: [plugin, STRIKETHROUGH_OPTIONS] as unknown as Pluggable,
      matched: true,
    }
  }
  if (Array.isArray(plugin) && isStrikethroughPlugin(plugin[0], plugin.slice(1))) {
    const existing = plugin[1]
    const options =
      existing && typeof existing === 'object' && !Array.isArray(existing)
        ? { ...existing, ...STRIKETHROUGH_OPTIONS }
        : STRIKETHROUGH_OPTIONS
    return {
      plugin: [plugin[0], options, ...plugin.slice(2)] as unknown as Pluggable,
      matched: true,
    }
  }
  return { plugin, matched: false }
}

/**
 * `@streamdown/cjk` appends `remark-cjk-friendly-gfm-strikethrough` without options, which
 * defaults back to `singleTilde: true` and overrides `remarkGfm`'s `{ singleTilde: false }`.
 * Wrap it so single `~...~` (e.g. home paths and shell prompts) never strikes through, while
 * keeping CJK emphasis, CJK autolink splitting, and `~~...~~` CJK strikethrough intact.
 */
export function createSingleTildeSafeCjkPlugin(base: CjkPlugin = cjk): CjkPlugin {
  let matchedStrikethrough = false
  const wrap = (plugin: Pluggable): Pluggable => {
    const result = withSingleTildeDisabled(plugin)
    if (result.matched) matchedStrikethrough = true
    return bindPluginTuple(result.plugin)
  }

  const remarkPluginsBefore = base.remarkPluginsBefore.map(wrap)
  const remarkPluginsAfter = [
    remarkCjkAutolinkBoundary as unknown as Pluggable,
    ...base.remarkPluginsAfter.map(wrap),
  ]

  if (!matchedStrikethrough) {
    throw new Error(
      'Failed to locate the GFM strikethrough plugin in @streamdown/cjk to disable single-tilde strikethrough',
    )
  }

  return {
    ...base,
    remarkPluginsBefore,
    remarkPluginsAfter,
    remarkPlugins: [...remarkPluginsBefore, ...remarkPluginsAfter],
  }
}

export const cjkPlugin: CjkPlugin = createSingleTildeSafeCjkPlugin()

/**
 * Streamdown's default remark plugins with GFM single-tilde strikethrough disabled: only `~~text~~`
 * strikes text through, so home paths (`~/a`, `~/b`) and shell prompts (`~#`) stay intact.
 */
export const defaultRemarkPluginsNoSingleTilde: RemarkPlugins = Object.entries(
  defaultRemarkPlugins,
).map(([name, plugin]): RemarkPlugins[number] =>
  bindPluginTuple(
    name === 'gfm' && Array.isArray(plugin)
      ? ([plugin[0], STRIKETHROUGH_OPTIONS] as RemarkPlugins[number])
      : plugin,
  ),
)
