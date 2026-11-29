import type { AutoFixWatch } from '@shared/autofix'

export interface AutoFixCalls {
  put: { params: { watch: AutoFixWatch }; result: null }
  get: { params: { prUrl: string }; result: AutoFixWatch | null }
  all: { params: void; result: AutoFixWatch[] }
  active: { params: void; result: AutoFixWatch[] }
  remove: { params: { prUrl: string }; result: null }
}

export type AutoFixCallName = keyof AutoFixCalls

export type AutoFixCall = {
  [K in AutoFixCallName]: { name: K; params: AutoFixCalls[K]['params'] }
}[AutoFixCallName]
