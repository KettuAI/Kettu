import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'

/** Copies text to the clipboard and shows a toast with the result. */
export function copyWithToast(text: string, done: string): void {
  void navigator.clipboard.writeText(text).then(
    () => toast(done),
    (error: unknown) => toast(errorMessage(error)),
  )
}
