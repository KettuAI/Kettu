import type { ProjectHooksDecision } from '@shared/thread'
import type { JsonFile, ProjectHooksAnswer, ProjectHooksFile } from './storage'

/**
 * The user's answers about what a folder's own settings make an agent's harness run or change, by
 * the folder's path key, then the harness, then a digest of those settings, so any change asks
 * again. Settings nobody answered for are held like refused ones, so a repository cannot run a
 * command before the user agrees.
 */
export class ProjectHooksAnswers {
  private folders: ProjectHooksFile['folders'] = {}

  constructor(private readonly file: JsonFile<ProjectHooksFile>) {}

  async load(): Promise<void> {
    this.folders = (await this.file.load()).folders
  }

  flush(): Promise<void> {
    return this.file.flush()
  }

  /** Whether the folder's settings with this digest may apply: null while nobody answered. */
  allowed(folder: string, digest: string, harness = 'claude-code'): boolean | null {
    const answers = Object.hasOwn(this.folders, folder) ? this.folders[folder] : undefined
    const answer = answers && Object.hasOwn(answers, harness) ? answers[harness] : undefined
    if (!answer) return null
    if (answer.decision === 'all') return true
    if (!('digest' in answer)) return false
    return answer.digest === digest ? answer.decision === 'use' : null
  }

  /** Read-only snapshot of all recorded folder harness answers, keyed by canonical folder key. */
  snapshot(): Readonly<Record<string, Readonly<Record<string, ProjectHooksAnswer>>>> {
    return this.folders
  }

  /** Whether any folder currently holds a skipped project settings or hooks decision. */
  hasAnySkipped(): boolean {
    for (const folder of Object.keys(this.folders)) {
      if (this.hasSkipped(folder)) return true
    }
    return false
  }

  /** Whether `folder` (optionally narrowed to `harness`) has a skipped settings/hooks decision. */
  hasSkipped(folder: string, harness?: string): boolean {
    const answers = Object.hasOwn(this.folders, folder) ? this.folders[folder] : undefined
    if (!answers) return false
    if (harness !== undefined) {
      return Object.hasOwn(answers, harness) && answers[harness]?.decision === 'skip'
    }
    return Object.values(answers).some((answer) => answer.decision === 'skip')
  }

  /**
   * Flips digest-bound skipped settings/hooks in `folder` to `use`. Legacy digest-less `skip`
   * entries are removed rather than promoted to `all`, so the next attach asks with actual content.
   */
  allowSkipped(folder: string): boolean {
    const before = Object.hasOwn(this.folders, folder) ? this.folders[folder] : undefined
    if (!before) return false
    let changed = false
    const nextHarnesses: Record<string, ProjectHooksAnswer> = {}
    for (const [harness, entry] of Object.entries(before)) {
      if (entry.decision === 'skip') {
        changed = true
        if ('digest' in entry) {
          nextHarnesses[harness] = { decision: 'use', digest: entry.digest }
        }
      } else {
        nextHarnesses[harness] = entry
      }
    }
    if (!changed) return false
    const next = { ...this.folders }
    if (Object.keys(nextHarnesses).length > 0) next[folder] = nextHarnesses
    else delete next[folder]
    this.folders = next
    this.file.save({ version: 2, folders: this.folders })
    return true
  }

  /** Removes all recorded project settings/hooks decisions for `folder` so next attach asks fresh. */
  reset(folder: string): boolean {
    if (!Object.hasOwn(this.folders, folder)) return false
    const next = { ...this.folders }
    delete next[folder]
    this.folders = next
    this.file.save({ version: 2, folders: this.folders })
    return true
  }

  answer(
    folder: string,
    digest: string,
    decision: ProjectHooksDecision,
    harness = 'claude-code',
  ): void {
    const answer: ProjectHooksAnswer = decision === 'all' ? { decision } : { decision, digest }
    const before = Object.hasOwn(this.folders, folder) ? this.folders[folder] : {}
    this.folders = { ...this.folders, [folder]: { ...before, [harness]: answer } }
    this.file.save({ version: 2, folders: this.folders })
  }
}
