/** Opens a folder or file in the best available editor, or the system default app on macOS. */
export async function openInEditor(path: string): Promise<void> {
  await window.kettu.editors.openDefault(path)
}
