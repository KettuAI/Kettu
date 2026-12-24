// React error boundary with automatic navigation-key reset and a native recovery view so an
// unexpected render error never turns the window into an unrecoverable blank screen.

import { Component, type ErrorInfo, type ReactNode } from 'react'
import { AlertCircleIcon, RefreshIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import { cn } from '@renderer/lib/utils'

export interface ErrorBoundaryProps {
  /** Resets a caught error when it changes, as with the active view; objects by identity. */
  resetKey?: unknown
  /** Optional label written to the console error log for diagnostics. */
  label?: string
  /** Optional fallback renderer replacing the default recovery card. */
  fallback?: (args: { error: Error; reset: () => void }) => ReactNode
  /** Optional recovery navigation callback (for example, returning to New session). */
  onRecover?: () => void
  /** Show a Reload window action alongside Retry (used by the top-level window boundary). */
  reload?: boolean
  className?: string
  children?: ReactNode
}

interface ErrorBoundaryState {
  error: Error | null
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: toError(error) }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    const tag = this.props.label ? `[ErrorBoundary:${this.props.label}]` : '[ErrorBoundary]'
    console.error(tag, error, info.componentStack)
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error !== null && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null })
    }
  }

  private reset = (): void => {
    this.setState({ error: null })
  }

  override render(): ReactNode {
    const { error } = this.state
    if (error === null) return this.props.children
    if (this.props.fallback) {
      return this.props.fallback({ error, reset: this.reset })
    }
    return (
      <ErrorBoundaryFallback
        error={error}
        onRetry={this.reset}
        onRecover={this.props.onRecover}
        reload={this.props.reload}
        className={this.props.className}
      />
    )
  }
}

export function ErrorBoundaryFallback({
  error,
  onRetry,
  onRecover,
  reload = false,
  className,
}: {
  error: Error
  onRetry: () => void
  onRecover?: () => void
  reload?: boolean
  className?: string
}) {
  const { t } = useTranslation('common')
  const detail = error.message?.trim() || error.name || 'Unexpected error'
  return (
    <div
      role="alert"
      data-error-boundary=""
      className={cn(
        'flex h-full min-h-0 w-full flex-col items-center justify-center p-6 text-center',
        className,
      )}
    >
      <div className="flex w-full max-w-[calc(28rem*var(--ui-scale))] flex-col items-center gap-3 rounded-xl border border-(--border-subtle) bg-(--bg-surface) px-5 py-5 shadow-card">
        <span className="grid size-9 place-items-center rounded-[calc(var(--radius)*5/3)] bg-(--danger-tint) text-danger">
          <HugeiconsIcon icon={AlertCircleIcon} strokeWidth={1.9} size={18} aria-hidden />
        </span>
        <div className="flex flex-col gap-1">
          <h2 className="text-ui font-medium text-primary">{t('errors.viewCrashedTitle')}</h2>
          <p className="text-small text-pretty text-secondary">{t('errors.viewCrashedBody')}</p>
        </div>
        <pre
          data-selectable=""
          className="max-h-28 w-full overflow-auto rounded-lg bg-(--bg-subtle) px-3 py-2 text-left font-mono text-meta leading-relaxed whitespace-pre-wrap text-tertiary"
        >
          {detail}
        </pre>
        <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
          <Button type="button" size="sm" onClick={onRetry}>
            <HugeiconsIcon
              icon={RefreshIcon}
              strokeWidth={1.9}
              size={14}
              aria-hidden
              data-icon="inline-start"
            />
            {t('actions.retry')}
          </Button>
          {onRecover && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                onRetry()
                onRecover()
              }}
            >
              {t('errors.newSession')}
            </Button>
          )}
          {reload && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => window.location.reload()}
            >
              {t('errors.reloadWindow')}
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}
