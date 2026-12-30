// Hand-written guards for every request on the agent host port. A validator returns a fresh
// params object with only the known fields, or throws `invalid_params` before anything runs.

import type { Platform } from '@shared/platform'
import { agentsValidators } from './validate/methods/agents'
import { marketValidators } from './validate/methods/market'
import { libraryValidators } from './validate/methods/library'
import { botsValidators } from './validate/methods/bots'
import { remindersValidators } from './validate/methods/reminders'
import { projectsValidators } from './validate/methods/projects'
import { sessionsValidators } from './validate/methods/sessions'
import { computerValidators } from './validate/methods/computer'
import { tasksValidators } from './validate/methods/tasks'
import { artifactsValidators } from './validate/methods/artifacts'
import { localApiValidators } from './validate/methods/local-api'
import type { Validators } from './validate/methods/types'

export function createValidators(platform: Platform): Validators {
  return {
    ...agentsValidators(platform),
    ...marketValidators(platform),
    ...libraryValidators(platform),
    ...botsValidators(platform),
    ...remindersValidators,
    ...projectsValidators(platform),
    ...sessionsValidators(platform),
    ...computerValidators(),
    ...tasksValidators(platform),
    ...artifactsValidators(platform),
    ...localApiValidators,
  }
}
