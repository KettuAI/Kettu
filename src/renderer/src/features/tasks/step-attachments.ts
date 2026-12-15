// Reads browser FileList selections into bounded `StepInputAttachment[]` for `triggerInput` / `retriggerStep`.

import {
  MAX_STEP_INPUT_ATTACHMENTS,
  STEP_INPUT_ATTACHMENT_DATA_CHARS,
  type StepInputAttachment,
} from '@shared/workflow'

export async function readStepAttachments(
  files: FileList | File[],
  existingCount = 0,
): Promise<StepInputAttachment[]> {
  const remaining = Math.max(0, MAX_STEP_INPUT_ATTACHMENTS - existingCount)
  const list = Array.from(files).slice(0, remaining)
  const out: StepInputAttachment[] = []
  for (const file of list) {
    const isImage = file.type.startsWith('image/')
    const filePath = (file as File & { path?: string }).path
    if (isImage) {
      const dataUrl = await new Promise<string | undefined>((resolve) => {
        const reader = new FileReader()
        reader.onload = () => {
          const result = typeof reader.result === 'string' ? reader.result : undefined
          resolve(result && result.length <= STEP_INPUT_ATTACHMENT_DATA_CHARS ? result : undefined)
        }
        reader.onerror = () => resolve(undefined)
        reader.readAsDataURL(file)
      })
      out.push({
        kind: 'image',
        name: file.name || 'image.png',
        ...(filePath ? { path: filePath } : {}),
        ...(file.type ? { mimeType: file.type } : {}),
        ...(dataUrl ? { dataUrl } : {}),
      })
    } else {
      out.push({
        kind: 'file',
        name: file.name || 'file',
        ...(filePath ? { path: filePath } : {}),
        ...(file.type ? { mimeType: file.type } : {}),
      })
    }
  }
  return out
}
