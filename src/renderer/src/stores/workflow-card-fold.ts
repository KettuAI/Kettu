import { keptPerArtifact } from './artifact-kept'

type Fold = 'open' | 'shut'

const folds = keptPerArtifact<Fold | null>(
  'workflow-card-folds',
  null,
  (value): value is Fold => value === 'open' || value === 'shut',
)

/**
 * The card a choice is for when a conversation went on past its workflow: the result at its end,
 * or the card above it, which only then folds by itself. Absent for the card anywhere else.
 */
type Place = 'above' | 'below' | undefined

const idOf = (taskId: string, place: Place): string => (place ? `${taskId}:${place}` : taskId)

/**
 * Whether the user folded a workflow's card in its conversation, by its requirement; null until
 * they choose, since a card neither folds nor opens as its workflow goes on.
 */
export function useWorkflowCardFold(taskId: string, place?: Place): Fold | null {
  return folds.use(idOf(taskId, place))
}

export function foldWorkflowCard(taskId: string, fold: Fold, place?: Place): void {
  folds.set(idOf(taskId, place), fold)
}
