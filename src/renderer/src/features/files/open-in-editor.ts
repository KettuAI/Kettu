/** Opens a folder or file in the editor used last, else the first one found, else asks for an app. */
export async function openInEditor(path: string): Promise<void> {
  const { editors, last } = await window.kettu.editors.list()
  // 排除外部终端，避免在文件预览点击「在编辑器中打开」时误把代码文件交给终端启动。
  const codeEditors = editors.filter((candidate) => candidate.kind !== 'terminal')
  const editor = codeEditors.find((candidate) => candidate.id === last) ?? codeEditors[0]
  if (editor) await window.kettu.editors.open(editor.id, path)
  else await window.kettu.editors.choose(path)
}
