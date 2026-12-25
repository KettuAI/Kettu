import { useCallback, useEffect, useState } from 'react'
import type { ProjectWorktreeSettings } from '@shared/git'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { useWorktreeChoice } from '@renderer/stores/worktree-choice'
import { readWorktreeSettings } from '@renderer/stores/worktree-settings'
import { changeProjectWorktrees } from './project-changes'

type Settings = ProjectWorktreeSettings
type Errors = Partial<Record<keyof Settings, string>>

const without = <T extends object>(from: T, key: keyof T): T => {
  const next = { ...from }
  delete next[key]
  return next
}

/** A project's worktree settings as its host has them, with what is being saved over them. */
export function useWorktreeSettings(path: string, wanted: boolean) {
  const [settings, setSettings] = useState<Settings | null>(null)
  const [failure, setFailure] = useState<'unsupported' | { message: string } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [pending, setPending] = useState<Partial<Settings>>({})
  const [errors, setErrors] = useState<Errors>({})

  useEffect(() => {
    if (!wanted) return
    let live = true
    readWorktreeSettings(path).then(
      (read) => {
        if (!live) return
        setSettings(read)
        setFailure(null)
      },
      (error: unknown) => {
        if (!live) return
        setFailure(
          errorCode(error) === 'unknown_method' ? 'unsupported' : { message: errorMessage(error) },
        )
      },
    )
    return () => {
      live = false
    }
  }, [path, wanted, attempt])

  /** Saves one setting; a failure is the caller's to show. */
  const save = useCallback(
    async (changes: Partial<Settings>) => {
      await changeProjectWorktrees(path, changes)
      const kept = useWorktreeChoice.getState().settings[path]
      setSettings((had) => kept ?? (had && { ...had, ...changes }))
    },
    [path],
  )

  /** Saves a choice, shown at once and put back with the reason when the host refuses it. */
  const choose = useCallback(
    async <K extends keyof Settings>(key: K, value: Settings[K]) => {
      setPending((now) => ({ ...now, [key]: value }))
      setErrors((now) => without(now, key))
      try {
        await save({ [key]: value })
      } catch (error) {
        setErrors((now) => ({ ...now, [key]: errorMessage(error) }))
      } finally {
        setPending((now) => (now[key] === value ? without(now, key) : now))
      }
    },
    [save],
  )

  return {
    settings: settings && { ...settings, ...pending },
    errors,
    failure,
    retry: () => {
      setFailure(null)
      setAttempt((n) => n + 1)
    },
    save,
    choose,
  }
}

export type WorktreeSettingsState = ReturnType<typeof useWorktreeSettings>
