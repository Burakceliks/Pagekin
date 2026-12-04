import { failureText, resultFailure } from '../../../i18n/app-errors'
import type { AuthorNote, Failure } from '../../../shared/failure'
import { currentInterfaceLocale } from '../../../stores/locale-store'

export function plotWriteFailureText(result: { failure?: Failure } | undefined, fallback: AuthorNote): string {
  const failure = result && resultFailure(result)
  return failureText(currentInterfaceLocale(), failure?.code === 'PLOT_THREAD_WRITE_FAILED' ? undefined : failure, { fallback })
}
