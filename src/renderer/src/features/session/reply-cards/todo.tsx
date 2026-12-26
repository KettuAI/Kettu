import { Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { plainCell, type ReplyCard } from '@shared/reply-cards'
import { CommandBar } from '../markdown/command-bar'
import { useSessionPlatform } from '../markdown/command'
import { useCard } from './card-context'
import { CardButton, CardFooter, CardText, CopyValue, Icon, WaitRows } from './parts'
import { DONE, readHow, type How } from './readers'
import { useTicked } from './use-ticked'

/** What only the user can do. Done, the agent goes on from there. */
export function Todo({ card }: { card: ReplyCard }) {
  const { t } = useTranslation('session')
  const { sessionId, send } = useCard()
  const [ticked, tick] = useTicked(card)
  const total = card.rows.length
  const press = (i: number) =>
    tick(ticked.includes(i) ? ticked.filter((other) => other !== i) : [...ticked, i])
  const submit = () => {
    const items = card.rows
      .filter((_, i) => ticked.includes(i))
      .map((row) => plainCell(row[0] ?? ''))
      .join(t('cards.listSeparator'))
    send(
      t('cards.todo.said', { items }),
      ticked.length === total
        ? t('cards.todo.all', { count: total })
        : t('cards.todo.some', { count: ticked.length }),
    )
  }
  return (
    <>
      <ul className="rc-todo">
        {card.rows.map((row, i) => {
          const on = ticked.includes(i)
          const [name = '', how = '', ...rest] = row
          const note = rest.filter((cell) => cell !== '' && !DONE.test(cell)).join(' · ')
          return (
            <li key={i} data-done={on || undefined}>
              <button
                type="button"
                className="rc-todo-press"
                role="checkbox"
                aria-checked={on}
                disabled={!card.done || sessionId === null}
                onClick={() => press(i)}
              >
                <span className="rc-box" data-on={on || undefined}>
                  <Icon icon={Tick02Icon} size={11} />
                </span>
                <span className="rc-name">
                  <span>{plainCell(name)}</span>
                </span>
              </button>
              {how !== '' && !DONE.test(how) && <HowTo how={readHow(how)} done={card.done} />}
              {note && (
                <p>
                  <CardText>{note}</CardText>
                </p>
              )}
            </li>
          )
        })}
        {!card.done && total < 3 && (
          <li>
            <WaitRows count={3 - total} height={48} />
          </li>
        )}
      </ul>
      {sessionId !== null && (
        <CardFooter hint={card.set.note ?? t('cards.todo.hint')}>
          <CardButton disabled={!card.done || ticked.length === 0} onClick={submit}>
            {ticked.length > 0 && ticked.length < total
              ? t('cards.todo.goOn', { count: ticked.length })
              : (card.set.submit ?? t('cards.todo.submit'))}
          </CardButton>
        </CardFooter>
      )}
    </>
  )
}

function HowTo({ how, done }: { how: How; done: boolean }) {
  const { sessionId } = useCard()
  if (how.kind === 'text') {
    return (
      <p>
        <CardText>{how.text}</CardText>
      </p>
    )
  }
  if (how.kind === 'value') return <Value value={how.value} />
  return (
    <>
      {sessionId !== null && done ? (
        <Command sessionId={sessionId} command={how.command} />
      ) : (
        <Value value={how.command} />
      )}
      {how.note && (
        <p>
          <CardText>{how.note}</CardText>
        </p>
      )}
    </>
  )
}

/** A command as a reply's shell block shows it, with Copy and Run. */
function Command({ sessionId, command }: { sessionId: string; command: string }) {
  const platform = useSessionPlatform(sessionId)
  if (platform === null) return <Value value={command} />
  return (
    <CommandBar
      sessionId={sessionId}
      platform={platform}
      code={command}
      language={platform === 'win32' ? 'powershell' : 'bash'}
      isIncomplete={false}
    />
  )
}

function Value({ value }: { value: string }) {
  const { t } = useTranslation('session')
  return (
    <div className="rc-value">
      <code data-selectable="">{value}</code>
      <CopyValue value={value} label={t('block.copy')} size={14} />
    </div>
  )
}
