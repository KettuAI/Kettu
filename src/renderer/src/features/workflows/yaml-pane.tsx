// Lossless YAML source editor pane for WorkflowEditorPage (used in both `yaml` and `split` modes).
// 复用项目内置 CodeMirror 6 + Kettu Shiki 主题与 YAML 高亮配置，提供行号、缩进、搜索与报错点击定位。

import { useEffect, useRef } from 'react'
import { indentWithTab } from '@codemirror/commands'
import { LanguageSupport, LRLanguage } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { search } from '@codemirror/search'
import { Annotation, Compartment, EditorState, type Extension } from '@codemirror/state'
import { keymap } from '@codemirror/view'
import { styleTags, tags } from '@lezer/highlight'
import { basicSetup, EditorView } from 'codemirror'
import { CodeIcon, Copy01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { WorkflowProblem } from '@shared/workflow'
import { Button } from '@renderer/components/ui/button'
import { editorTheme } from '@renderer/features/files/code-theme'
import { useCodeThemes } from '@renderer/features/session/markdown/code-themes'
import { Glyph } from '@renderer/features/shell/glyph'
import { useDark } from '@renderer/hooks/use-dark'

const EXTERNAL_SYNC = Annotation.define<boolean>()

function minimalTextChange(
  prev: string,
  next: string,
): { from: number; to: number; insert: string } | null {
  if (prev === next) return null
  const minLen = Math.min(prev.length, next.length)
  let start = 0
  while (start < minLen && prev.charCodeAt(start) === next.charCodeAt(start)) {
    start++
  }
  let prevEnd = prev.length
  let nextEnd = next.length
  while (
    prevEnd > start &&
    nextEnd > start &&
    prev.charCodeAt(prevEnd - 1) === next.charCodeAt(nextEnd - 1)
  ) {
    prevEnd--
    nextEnd--
  }
  return {
    from: start,
    to: prevEnd,
    insert: next.slice(start, nextEnd),
  }
}

/** 与 Files 代码编辑器一致的 YAML 语法着色：键名按 tagName 着色，标量值按 string 着色。 */
function yamlAsCodeBlocks(support: LanguageSupport): LanguageSupport {
  if (!(support.language instanceof LRLanguage)) return support
  const language = support.language.configure({
    props: [
      styleTags({
        'Key/Literal Key/QuotedLiteral': tags.tagName,
        'Literal BlockLiteralContent': tags.string,
      }),
    ],
  })
  return new LanguageSupport(language, support.support)
}

let cachedYamlLanguage: Promise<Extension> | null = null
function loadYamlLanguage(): Promise<Extension> {
  if (!cachedYamlLanguage) {
    const desc = languages.find((d) => d.name === 'YAML')
    cachedYamlLanguage = desc
      ? desc
          .load()
          .then(yamlAsCodeBlocks)
          .catch(() => [])
      : Promise.resolve([])
  }
  return cachedYamlLanguage
}

const yamlChrome = EditorView.theme({
  '&': {
    height: '100%',
    fontSize: 'var(--code-size)',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono)',
    fontVariantLigatures: 'var(--code-ligatures)',
    lineHeight: 'var(--code-line-height)',
    overscrollBehavior: 'contain',
  },
  '.cm-content': { padding: '12px 0' },
  '.cm-line': { paddingLeft: '6px', paddingRight: '14px' },
  '.cm-lineNumbers .cm-gutterElement': {
    minWidth: '38px',
    padding: '0 8px 0 12px',
    userSelect: 'none',
  },
})

/** 根据报错路径（如 `steps[1].outcomes[0]` 或行号提示）在 YAML 文本中粗略定位目标行。 */
function locateIssueLine(yamlText: string, at: string, message: string): number | null {
  const lineMatch = /\bline\s+(\d+)\b/i.exec(message)
  if (lineMatch) {
    const parsed = Number.parseInt(lineMatch[1]!, 10)
    if (Number.isFinite(parsed) && parsed >= 1) return parsed
  }
  const lines = yamlText.split('\n')
  const stepMatch = /^steps\[(\d+)\](?:\.([a-z_]+))?/i.exec(at)
  if (stepMatch) {
    const targetIdx = Number.parseInt(stepMatch[1]!, 10)
    const field = stepMatch[2]
    let seen = -1
    let stepStartLine: number | null = null
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!
      if (/^\s*-\s+id\s*:/.test(line)) {
        seen++
        if (seen === targetIdx) {
          stepStartLine = i + 1
          if (!field) return stepStartLine
        } else if (seen > targetIdx) {
          break
        }
      } else if (stepStartLine !== null && field) {
        const fieldRe = new RegExp(`^\\s+${field}\\s*:`)
        if (fieldRe.test(line)) return i + 1
      }
    }
    return stepStartLine
  }
  if (at && at !== 'yaml') {
    const topKey = at.split('.')[0]
    const re = new RegExp(`^\\s*${topKey}\\s*:`)
    const idx = lines.findIndex((l) => re.test(l))
    if (idx >= 0) return idx + 1
  }
  return null
}

export interface YamlPaneFocusRequest {
  token: number
  at: string
  message: string
}

export interface YamlPaneProps {
  yamlText: string
  syntaxError: string | null
  localProblems: WorkflowProblem[]
  serverProblems: WorkflowProblem[]
  localesCount: number
  hasComments: boolean
  focusRequest?: YamlPaneFocusRequest | null
  onChange: (next: string) => void
  onCopy: () => void
}

export function YamlPane({
  yamlText,
  syntaxError,
  localProblems,
  serverProblems,
  localesCount,
  hasComments,
  focusRequest,
  onChange,
  onCopy,
}: YamlPaneProps) {
  const { t } = useTranslation('tasks')
  const dark = useDark()
  const codeThemes = useCodeThemes()
  const themeId = dark ? codeThemes.dark : codeThemes.light

  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const themeCompartment = useRef(new Compartment())
  const langCompartment = useRef(new Compartment())
  const onChangeRef = useRef(onChange)
  const initialDocRef = useRef(yamlText)

  useEffect(() => {
    onChangeRef.current = onChange
  }, [onChange])

  // 初始化 CodeMirror 6 实例
  useEffect(() => {
    const parent = hostRef.current
    if (!parent) return
    const state = EditorState.create({
      doc: initialDocRef.current,
      extensions: [
        basicSetup,
        search({ top: true }),
        keymap.of([indentWithTab]),
        EditorView.lineWrapping,
        yamlChrome,
        themeCompartment.current.of([]),
        langCompartment.current.of([]),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return
          if (update.transactions.some((tr) => tr.annotation(EXTERNAL_SYNC))) return
          onChangeRef.current(update.state.doc.toString())
        }),
      ],
    })
    const view = new EditorView({ state, parent })
    viewRef.current = view

    let active = true
    void loadYamlLanguage().then((ext) => {
      if (!active || viewRef.current !== view) return
      view.dispatch({ effects: langCompartment.current.reconfigure(ext) })
    })

    return () => {
      active = false
      view.destroy()
      if (viewRef.current === view) viewRef.current = null
    }
  }, [])

  // 响应浅/深色或代码主题切换
  useEffect(() => {
    let active = true
    void editorTheme(themeId, dark).then((ext) => {
      const view = viewRef.current
      if (!active || !view) return
      view.dispatch({ effects: themeCompartment.current.reconfigure(ext) })
    })
    return () => {
      active = false
    }
  }, [themeId, dark])

  // 当画布/检查器或撤销重做更新外部 yamlText 时，无闪烁同步到编辑器文档
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const current = view.state.doc.toString()
    const change = minimalTextChange(current, yamlText)
    if (!change) return
    const prevCursor = Math.min(view.state.selection.main.head, yamlText.length)
    view.dispatch({
      changes: change,
      selection: { anchor: prevCursor },
      annotations: EXTERNAL_SYNC.of(true),
    })
  }, [yamlText])

  const jumpToIssue = (at: string, message: string) => {
    const view = viewRef.current
    if (!view) return
    const lineNo = locateIssueLine(view.state.doc.toString(), at, message)
    if (!lineNo) {
      view.focus()
      return
    }
    const clamped = Math.max(1, Math.min(lineNo, view.state.doc.lines))
    const line = view.state.doc.line(clamped)
    view.dispatch({
      selection: { anchor: line.from, head: line.to },
      effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
    })
    view.focus()
  }

  // 响应顶栏点击错误胶囊发出的定位请求，滚动高亮目标报错行
  useEffect(() => {
    if (!focusRequest) return
    const raf = requestAnimationFrame(() => {
      jumpToIssue(focusRequest.at, focusRequest.message)
    })
    return () => cancelAnimationFrame(raf)
  }, [focusRequest])

  const issues =
    syntaxError !== null
      ? [{ at: 'yaml', message: syntaxError }]
      : [...localProblems, ...serverProblems]

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-(--border-subtle) bg-subtle px-3.5 py-2 text-small text-secondary">
        <span className="inline-flex items-center gap-1.5">
          <Glyph icon={CodeIcon} size={13} />
          <span>{t('editor.yamlSyncHint')}</span>
          {localesCount > 0 && (
            <span className="rounded-full bg-surface px-2 py-0.5 text-[10.5px] text-secondary shadow-(--thread-card-shadow)">
              {t('editor.preservedLocales', { count: localesCount })}
            </span>
          )}
          {hasComments && (
            <span className="rounded-full bg-surface px-2 py-0.5 text-[10.5px] text-secondary shadow-(--thread-card-shadow)">
              {t('editor.preservedComments')}
            </span>
          )}
        </span>
        <Button size="xs" variant="outline" onClick={onCopy}>
          <Glyph icon={Copy01Icon} size={12} />
          <span>{t('editor.copyYaml')}</span>
        </Button>
      </div>

      <div ref={hostRef} className="min-h-0 flex-1 overflow-hidden" />

      {issues.length > 0 && (
        <div className="max-h-28 overflow-y-auto border-t border-(--border-subtle) bg-(--danger-tint) px-3.5 py-2 text-small text-danger">
          <ul className="flex flex-col gap-0.5">
            {issues.slice(0, 6).map((issue, idx) => (
              <li key={idx}>
                <button
                  type="button"
                  onClick={() => jumpToIssue(issue.at, issue.message)}
                  className="flex w-full items-baseline gap-1.5 rounded px-1 py-0.5 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--danger)_10%,transparent)]"
                >
                  {issue.at && <code className="shrink-0 font-mono opacity-80">{issue.at}</code>}
                  <span className="min-w-0 truncate">{issue.message}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
