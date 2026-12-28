/**
 * What a CRM backend may claim about a write that did not succeed.
 *
 * "Failed" is only true when the provider clearly rejected the write and no
 * part of it was applied. A dropped connection, a server error, a timeout or a
 * failure after an earlier part was accepted leaves the outcome uncertain, and
 * an uncertain write is never offered for an automatic retry.
 */
import { AMBIGUOUS_WRITE_ERROR_CODES, isCrmReadAction, type CrmBackendResult, type CrmMutationKind } from './types.js';

/** Follows the requests one backend call makes. */
export class WriteProgress {
  /** A changing request left for the provider. */
  sent = false;
  private uncertain = false;

  starting(method: string): void {
    if (method !== 'GET') this.sent = true;
  }

  /** An accepted or unclear answer to a changing request; a rejection changes nothing. */
  answered(method: string, status: number): void {
    if (method !== 'GET' && (status < 400 || status === 408 || status >= 500)) this.uncertain = true;
  }

  /** Runs one backend call and reports its failures for what they are. */
  async report(
    provider: 'GHL' | 'TWENTY',
    action: CrmMutationKind,
    call: () => Promise<CrmBackendResult>,
  ): Promise<CrmBackendResult> {
    const read = isCrmReadAction(action);
    let result: CrmBackendResult;
    try {
      result = await call();
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'unknown';
      return !read && this.sent
        ? { ok: false, errorCode: `${provider}_AMBIGUOUS_WRITE`, errorMessage, retryable: false }
        : { ok: false, errorCode: `${provider}_LIVE_ERROR`, errorMessage, retryable: read };
    }
    if (result.ok || read || !this.uncertain || AMBIGUOUS_WRITE_ERROR_CODES.has(result.errorCode)) return result;
    return {
      ok: false,
      errorCode: `${provider}_AMBIGUOUS_WRITE`,
      errorMessage: `${result.errorCode}: ${result.errorMessage}`,
      retryable: false,
    };
  }
}

/** Rejections a caller may retry: the provider refused before doing anything. */
const REJECTED_BUT_RETRYABLE: ReadonlySet<string> = new Set(['GHL_RATE_LIMIT', 'TWENTY_HTTP_429']);

/**
 * Whether a failed write must be treated as possibly applied. A backend that
 * calls an unknown failure "retryable" is not believed: a retry could repeat it.
 */
export function isUncertainFailure(failure: { errorCode: string; retryable?: boolean }): boolean {
  return (
    AMBIGUOUS_WRITE_ERROR_CODES.has(failure.errorCode) ||
    (failure.retryable === true && !REJECTED_BUT_RETRYABLE.has(failure.errorCode))
  );
}
