// What an SSH server asks the user at sign-in, such as a one-time code. The server's own words sit
// in a box of their own that says so, since a server could word them as if Kettu asked.

import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { isSignInAnswer, MAX_SIGN_IN_ANSWER_BYTES } from '@shared/ssh-sign-in'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Spinner } from '@renderer/components/ui/spinner'
import { SSH_INPUT_CLASS } from '@renderer/features/settings/ssh-servers/ssh-login-draft'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import {
  answerSshSignIn,
  useSshSignInStore,
  type SshSignInRequest,
} from '@renderer/stores/ssh-sign-in'
import './ssh-sign-in.css'

export function SshSignInDialog() {
  const request = useSshSignInStore((s) => s.requests[0] ?? null)
  const [last, setLast] = useState(request)
  if (request && request !== last) setLast(request)
  // The closing dialog keeps its words, never an answer: the fields leave with the request.
  const shown = request ?? last
  return (
    <Dialog
      protected
      surface="secret-entry"
      open={request !== null}
      activationKey={request?.ask.askId ?? null}
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && request) void answerSshSignIn(request, null)
      }}
    >
      {shown && <Body key={shown.ask.askId} request={shown} open={request !== null} />}
    </Dialog>
  )
}

function Body({ request, open }: { request: SshSignInRequest; open: boolean }) {
  const { t } = useTranslation('ssh')
  const popup = useRef<HTMLDivElement>(null)
  const { ask, sent } = request
  const session = useSessionsStore((s) =>
    ask.sessionId === null ? undefined : s.byId[ask.sessionId],
  )
  return (
    <DialogContent
      ref={popup}
      size="confirm"
      // One that comes up on its own takes no typing meant for something else in the window.
      initialFocus={ask.sessionId === null ? undefined : popup}
    >
      <DialogHeader>
        <DialogTitle>{t('signIn.title', { server: ask.server })}</DialogTitle>
        <DialogDescription>
          {ask.address !== ask.server && <span className="ssi-address">{ask.address}</span>}
          {ask.jumpFor && <span>{t('signIn.jumpHost', { target: ask.jumpFor })}</span>}
          {session && <span>{t('signIn.forSession', { title: sessionTitle(session) })}</span>}
        </DialogDescription>
      </DialogHeader>
      {open && (
        <Questions
          key={ask.round}
          request={request}
          focus={ask.sessionId === null || ask.round > 1}
        />
      )}
      {sent && (
        <span className="sr-only" role="status">
          {t('signIn.waiting')}
        </span>
      )}
    </DialogContent>
  )
}

function Questions({ request, focus }: { request: SshSignInRequest; focus: boolean }) {
  const { t } = useTranslation(['ssh', 'common'])
  const { ask, sent } = request
  const [answers, setAnswers] = useState(() => ask.prompts.map(() => ''))
  const ready = answers.every(isSignInAnswer)

  const submit = (): void => {
    if (sent || !ready) return
    void answerSshSignIn(request, answers)
    setAnswers(ask.prompts.map(() => ''))
  }

  return (
    <form
      noValidate
      autoComplete="off"
      className="contents"
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <section className="ssi-server" aria-label={t('ssh:signIn.fromServer')}>
        <small className="ssi-server__from">{t('ssh:signIn.fromServer')}</small>
        {ask.title && <b className="ssi-server__title">{ask.title}</b>}
        {ask.instructions && <p>{ask.instructions}</p>}
        {ask.prompts.map((prompt, index) => (
          <label key={index} className="ssi-question">
            <span>{prompt.text || t('ssh:signIn.answer')}</span>
            <input
              type={prompt.echo ? 'text' : 'password'}
              name={`ssh-answer-${index}`}
              value={answers[index]}
              autoFocus={focus && index === 0}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              maxLength={MAX_SIGN_IN_ANSWER_BYTES}
              disabled={sent}
              className={`${SSH_INPUT_CLASS} font-mono`}
              onKeyDown={(event) => {
                // Enter that ends an input method's composition is not an answer yet.
                if (
                  event.key === 'Enter' &&
                  (event.nativeEvent.isComposing || event.keyCode === 229)
                ) {
                  event.preventDefault()
                }
              }}
              onChange={(event) => {
                const { value } = event.target
                setAnswers((all) => all.map((answer, i) => (i === index ? value : answer)))
              }}
            />
          </label>
        ))}
      </section>
      <p className="ssi-note">{t('ssh:signIn.once')}</p>
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          size="md"
          onClick={() => void answerSshSignIn(request, null)}
        >
          {t('common:actions.cancel')}
        </Button>
        <Button type="submit" size="md" disabled={sent || !ready}>
          {sent && <Spinner data-icon="inline-start" />}
          {t('ssh:signIn.submit')}
        </Button>
      </DialogFooter>
    </form>
  )
}
