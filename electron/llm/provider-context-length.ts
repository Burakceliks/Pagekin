import { ignoreFailure } from '../../src/shared/ignore-failure'
import { parseProviderContextLength } from '../../src/shared/provider-context-length'

export async function providerFailureCode(response: Response, options: { signal: AbortSignal; onContextWindow?: (tokens: number) => void }): Promise<'LLM_CONTEXT_LENGTH_EXCEEDED' | 'LLM_REQUEST_FAILED'> {
  if (response.status !== 400) {
    const cancellation = response.body?.cancel()
    if (cancellation) void ignoreFailure('Failed to discard provider error response body', () => cancellation)
    return 'LLM_REQUEST_FAILED'
  }
  let body = ''
  try { body = await response.text() }
  catch (error) {
    if (options.signal.aborted) throw error
  }
  const { exceeded, windowTokens } = parseProviderContextLength(body)
  if (windowTokens !== null) options.onContextWindow?.(windowTokens)
  return exceeded ? 'LLM_CONTEXT_LENGTH_EXCEEDED' : 'LLM_REQUEST_FAILED'
}
