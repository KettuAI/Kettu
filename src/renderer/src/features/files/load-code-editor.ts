import { isDark } from '@renderer/hooks/use-dark'
import { useThemesStore } from '@renderer/stores/themes'
import CodeEditor from './code-editor'
import { editorTheme } from './code-theme'

/** Resolve the first theme under the editor's existing placeholder, before mounting it. */
export async function loadCodeEditor() {
  const dark = isDark()
  const themes = useThemesStore.getState().codeThemes
  await editorTheme(dark ? themes.dark : themes.light, dark)
  return { default: CodeEditor }
}
