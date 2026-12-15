import { createPaymentFrames } from './payment-frames.js';
import { reserveUntracedContext } from './context-tracing.js';
import { isProtectedPage, liveFieldValues, markProtectedPage, scrubDeep } from './protected-redaction.js';

function toJsonValue(value) {
  if (value === undefined) return undefined;
  try { return JSON.parse(JSON.stringify(value)); } catch { return String(value); }
}

// Secret and payment-frame results are the vault's own channel: its scripts
// report only status and selected option values, and model-facing tools
// cannot request either mode, so those results are not scrubbed here.
// One route operation, also exercised by fixture HTTP integration tests. The
// server still owns authentication, tab ownership, per-user and per-tab locking.
export function createEvaluateOperation({ paymentFrames = createPaymentFrames(), events }) {
  return async function evaluateOperation(page, body, { userId, tabId }) {
    const { expression, paymentOperation, frameId, merchantOrigin, frameOrigin, secret } = body;
    if (paymentOperation === 'discover') {
      return paymentFrames.discover(page, merchantOrigin);
    }
    if (paymentOperation === 'evaluate') {
      return paymentFrames.evaluate(page, { expression, frameId, merchantOrigin, frameOrigin });
    }
    // Never downgrade a misspelled/malformed frame request to page evaluation.
    if (paymentOperation !== undefined || frameId !== undefined || merchantOrigin !== undefined || frameOrigin !== undefined) {
      const err = new Error('Invalid payment frame operation');
      err.code = 'payment_frame_binding';
      throw err;
    }
    if (secret === true) { reserveUntracedContext(page.context()); markProtectedPage(page); }
    if (secret !== true) events.emit('tab:evaluate', { userId, tabId, expression });
    let result = await page.evaluate(expression);
    // An ordinary evaluation on a page that already holds protected input is
    // scrubbed like any other read of it, for the caller and for plugins.
    // Results are normalized to their JSON form first, so values such as URL
    // objects are scrubbed as the strings the response will carry.
    if (secret !== true && isProtectedPage(page)) result = scrubDeep(toJsonValue(result), await liveFieldValues(page), { pageContent: true });
    if (secret !== true) events.emit('tab:evaluated', { userId, tabId, result });
    return result;
  };
}
