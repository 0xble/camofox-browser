import crypto from 'crypto';

export function safePageUrl(page) {
  try { return page?.url?.() || 'unknown'; } catch { return 'unknown'; }
}

export function urlDomain(url) {
  try {
    const parsed = new URL(url);
    return parsed.hostname || 'unknown';
  } catch {
    return 'unknown';
  }
}

export function hashIdentifier(value) {
  if (value === undefined || value === null || value === '') return null;
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
}

export function isDeadContextError(err) {
  const msg = err && err.message || '';
  return msg.includes('Target page, context or browser has been closed') ||
         msg.includes('browser has been closed') ||
         msg.includes('Context closed') ||
         msg.includes('Browser closed');
}

export function isPageCrashedError(err) {
  const msg = err && err.message || '';
  return msg.includes('Page crashed') ||
         msg.includes('Target crashed') ||
         msg.includes('crashed page');
}

export function isTimeoutError(err) {
  const msg = err && err.message || '';
  return msg.includes('timed out after') ||
         (msg.includes('Timeout') && msg.includes('exceeded'));
}

export function isTabLockQueueTimeout(err) {
  return err && err.message === 'Tab lock queue timeout';
}

export function isTabDestroyedError(err) {
  return err && err.message === 'Tab destroyed';
}

export function isStaleRefsError(err) {
  return err?.code === 'stale_refs' || err?.name === 'StaleRefsError';
}

export function isUserConcurrencyTimeout(err) {
  const msg = err && err.message || '';
  return msg.includes('User concurrency limit reached') || msg.includes('concurrency limit reached');
}

export function isBrowserLaunchError(err) {
  const msg = err && err.message || '';
  return msg.includes('Browser launch timeout') || msg.includes('Failed to launch');
}

export function isNavigationRaceError(err) {
  const msg = err && err.message || '';
  return msg.includes('Execution context was destroyed') ||
         msg.includes('Cannot find context with specified id') ||
         msg.includes('Frame was detached') ||
         msg.includes('Navigation failed because page was closed') ||
         msg.includes('Navigation interrupted') ||
         msg.includes('is interrupted by another navigation') ||
         msg.includes('NS_ERROR_ABORT') ||
         msg.includes('NS_ERROR_NET_INTERRUPT') ||
         msg.includes('NS_BINDING_ABORTED') ||
         msg.includes('ERR_ABORTED');
}

export function isAmbiguousSelectorError(err) {
  const msg = err && err.message || '';
  return msg.includes('strict mode violation') && msg.includes('resolved to');
}

export function isInvalidSelectorError(err) {
  if (err?.code === 'invalid_selector') return true;
  const msg = err && err.message || '';
  return msg.includes('Unexpected token') && msg.includes('selector') ||
         msg.includes('Unsupported token') && msg.includes('selector') ||
         msg.includes('Malformed selector') ||
         msg.includes('Invalid selector') ||
         msg.includes('is not a valid selector');
}

// Playwright evaluates an expression string, so a caller sending a statement
// ("return x") gets a compile-time SyntaxError. That is a malformed request, not a
// server fault, but it currently falls through to 500 -- which also reports every
// caller typo to Sentry as an unhandled exception.
//
// Matched on message text because Playwright serializes the page-side error and drops
// the original `name`. These are SpiderMonkey's compile-time messages; camofox is
// Firefox-only, so there is no second engine's phrasing to cover. Runtime failures
// ("x is not defined", "can't access property") are deliberately excluded -- those
// depend on page state, so they are not necessarily the caller's mistake.
export function isInvalidExpressionError(err) {
  if (err?.code === 'invalid_expression') return true;
  const msg = err && err.message || '';
  return msg.includes('return not in function') ||
         msg.includes('await is only valid in') ||
         msg.includes('expected expression, got') ||
         msg.includes('unexpected token:') ||
         msg.includes('missing ) after argument list') ||
         msg.includes('missing } after') ||
         msg.includes('missing variable name') ||
         msg.includes('literal not terminated') ||
         msg.includes('unterminated regular expression literal') ||
         msg.includes('redeclaration of');
}

export function isElementInteractionError(err) {
  if (err?.code === 'element_not_actionable') return true;
  const msg = err && err.message || '';
  return msg.includes('Element not actionable') ||
         msg.includes('not visible') ||
         msg.includes('Malformed value') ||
         msg.includes('not an <input>') ||
         msg.includes('Input of type "submit" cannot be filled') ||
         msg.includes('is not fillable') ||
         msg.includes('Element is outside of the viewport') ||
         msg.includes('element is not attached') ||
         msg.includes('Element is not attached') ||
         msg.includes('no bounding box') ||
         msg.includes('waiting for locator(') ||
         msg.includes('intercepts pointer events');
}

export function browserErrorStatus(err) {
  if (err?.code === 'human_handoff_required') return 409;
  if (err?.code === 'handoff_unavailable') return 409;
  if (err?.code === 'tab_destroyed' || err?.code === 'tab_wedged') return 410;
  if (err?.code === 'shared_page_unavailable' || err?.code === 'request_timeout' || err?.code === 'identity_transition_timeout') return 503;
  if (err?.code === 'operation_timeout') return 503;
  if (isTabDestroyedError(err) || isPageCrashedError(err)) return 410;
  if (isStaleRefsError(err) || isElementInteractionError(err) || isAmbiguousSelectorError(err)) return 422;
  if (isTimeoutError(err)) return 503;
  if (isInvalidSelectorError(err)) return 400;
  if (isInvalidExpressionError(err)) return 400;
  if (isNavigationRaceError(err)) return 409;
  if (isDeadContextError(err) || isTabLockQueueTimeout(err) || isUserConcurrencyTimeout(err) || isBrowserLaunchError(err)) return 503;
  return err?.statusCode || null;
}

export function browserErrorCode(err) {
  if (err?.code === 'human_handoff_required') return 'human_handoff_required';
  if (err?.code === 'handoff_unavailable') return 'handoff_unavailable';
  if (err?.code === 'tab_destroyed') return 'tab_destroyed';
  if (err?.code === 'shared_page_unavailable' || err?.code === 'request_timeout' || err?.code === 'identity_transition_timeout' || err?.code === 'new_page_timeout') return err.code;
  if (err?.code === 'operation_timeout') return 'operation_timeout';
  if (isPageCrashedError(err)) return 'page_crashed';
  if (isTabDestroyedError(err)) return 'tab_destroyed';
  if (isStaleRefsError(err)) return 'stale_refs';
  if (isInvalidSelectorError(err)) return 'invalid_selector';
  if (isInvalidExpressionError(err)) return 'invalid_expression';
  if (isAmbiguousSelectorError(err)) return 'ambiguous_selector';
  if (isNavigationRaceError(err)) return 'navigation_race';
  if (isDeadContextError(err)) return 'session_expired';
  if (isTabLockQueueTimeout(err)) return 'tab_unresponsive';
  if (isUserConcurrencyTimeout(err)) return 'concurrency_timeout';
  if (isBrowserLaunchError(err)) return 'browser_launch_timeout';
  if (isElementInteractionError(err)) return 'element_not_actionable';
  // A Playwright per-call timeout leaves the tab in place, like the tab-lock
  // timeout, but does not count toward the unresponsive-tab streak.
  if (isTimeoutError(err)) return 'operation_timeout';
  return err?.code || null;
}

export function browserErrorRecovery(err) {
  const code = browserErrorCode(err);
  if (code === 'human_handoff_required') return 'human_handoff';
  if (code === 'page_crashed' || code === 'tab_destroyed' || code === 'tab_wedged') return 'create_new_tab';
  if (code === 'tab_unresponsive' || code === 'operation_timeout' || code === 'tab_busy') return 'retry';
  if (code === 'stale_refs' || code === 'element_not_actionable' || code === 'ambiguous_selector' || code === 'navigation_race') return 'snapshot_then_retry';
  if (code === 'session_expired' || code === 'concurrency_timeout' || code === 'browser_launch_timeout' || code === 'shared_page_unavailable' || code === 'request_timeout' || code === 'refs_unavailable' || code === 'new_page_timeout') return 'retry';
  return null;
}

export function isRetryableBrowserError(err) {
  return err?.code !== 'human_handoff_required' && Boolean(browserErrorRecovery(err));
}
