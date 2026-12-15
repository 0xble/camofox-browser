import { assertUntracedContext, reserveUntracedContext } from './context-tracing.js';
import { MERCHANT_PAYMENT_CHAINS, PAYMENT_FRAME_ORIGINS, exactOrigin, frameDocumentOrigin, onPinnedChain } from './payment-frames.js';
import { uniqueOptionValue } from './select-option.js';
import { markProtectedPage } from './protected-redaction.js';

const NON_TEXT_INPUT_TYPES = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']);

function refused() {
  const error = new Error('Protected type refused; take a fresh snapshot and retry with a current ref.');
  error.code = 'protected_type_refused';
  error.statusCode = 422;
  return error;
}

function urlOrigin(url) {
  try { return new URL(url).origin; } catch { return null; }
}

// Runs in the target's document. Returns 'filled', 'mismatch', or 'refused';
// never the value. Focus is checked on the element's own root, so an input
// inside a shadow root is compared with that root's active element.
function writeBoundText(el, { want, origin }) {
  if (!el.isConnected || window.origin !== origin || location.origin !== origin) return 'refused';
  if (el.disabled || el.readOnly || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) return 'refused';
  const root = el.getRootNode();
  el.focus({ preventScroll: true });
  if (root.activeElement !== el) return 'refused';
  el.select();
  // select() is page-reachable code; re-check binding immediately before the
  // insert so a focus handoff during it can never redirect the text.
  if (!el.isConnected || el.ownerDocument !== document || root.activeElement !== el || location.origin !== origin) return 'refused';
  const inserted = document.execCommand('insertText', false, want);
  if (root.activeElement !== el) return 'refused';
  // Fallback only when the editor refused the insert; a processor's own
  // formatting of an inserted value is kept.
  if (!inserted) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, want);
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const digits = s => s.replace(/\D/g, '');
  const have = el.value;
  return (/^\d[\d\s-]*$/.test(want) ? digits(have) === digits(want) : have === want) ? 'filled' : 'mismatch';
}

// Dependency injection is module-only, never HTTP/config/env input. Local
// synthetic-browser tests inject their ephemeral processor origin here.
export function createProtectedType({ processorOrigins = PAYMENT_FRAME_ORIGINS, merchantChains = MERCHANT_PAYMENT_CHAINS } = {}) {
  const processors = new Set(processorOrigins);

  /**
   * Live document origins of `frame` and each ancestor below `main`, outermost
   * first, or null when any frame is detached, sandboxed, off `candidates`, or
   * not under `main`.
   */
  async function pathOrigins(frame, main, candidates) {
    const origins = [];
    for (let f = frame; f !== main; f = f.parentFrame()) {
      if (!f) return null;
      const origin = await frameDocumentOrigin(f, candidates);
      if (!origin) return null;
      origins.unshift(origin);
    }
    return origins;
  }

  /**
   * Write vault-sourced text into one element without ever returning it.
   *
   * The top-level document must be `merchantOrigin`. The target's document, and
   * every frame between it and the page, must be either (a) the merchant or a
   * shared processor by live document origin (Google Workspace nests its
   * payments frame inside its own frame), or (b) exactly a prefix of a chain
   * pinned to this merchant in MERCHANT_PAYMENT_CHAINS. No sandboxed frame may
   * be on the path. A native select chooses its unique matching option. The
   * element handle pins the document: a navigation between the checks and the
   * write fails closed. Returns only whether the field now holds the value.
   */
  return async function protectedType(page, locator, text, { merchantOrigin }) {
    exactOrigin(merchantOrigin);
    if (typeof text !== 'string' || !text) throw refused();
    assertUntracedContext(page.context());
    const shared = new Set([merchantOrigin, ...processors]);
    const pinned = Object.hasOwn(merchantChains, merchantOrigin) ? merchantChains[merchantOrigin] : [];
    const candidates = new Set([...shared, ...pinned.flat()]);
    const main = page.mainFrame();
    if (urlOrigin(main.url()) !== merchantOrigin) throw refused();
    const handle = await locator.elementHandle({ timeout: 10000 });
    try {
      const frame = await handle.ownerFrame();
      if (!frame) throw refused();
      const origins = await pathOrigins(frame, main, candidates);
      if (!origins) throw refused();
      if (!origins.every(origin => shared.has(origin)) && !onPinnedChain(origins, pinned)) throw refused();
      const target = await handle.evaluate((el, nonText) => {
        const tag = el.tagName;
        const type = tag === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
        const kind = tag === 'SELECT' ? 'select'
          : (tag === 'TEXTAREA' || (tag === 'INPUT' && !nonText.includes(type))) ? 'text' : null;
        return { origin: window.origin === location.origin ? location.origin : null, kind, disabled: !!el.disabled };
      }, [...NON_TEXT_INPUT_TYPES]);
      // The element's own document must be the frame whose origin was just verified.
      if (target.origin !== (origins.at(-1) ?? merchantOrigin) || !target.kind || target.disabled) throw refused();
      reserveUntracedContext(page.context());
      if (target.kind === 'select') {
        markProtectedPage(page);
        const value = await handle.evaluate(uniqueOptionValue, text);
        if (typeof value !== 'string') throw refused();
        await handle.selectOption({ value }, { timeout: 10000 });
        return { filled: await handle.evaluate((el, v) => el.value === v, value), kind: 'select' };
      }
      // Write inside the checked element's own document in one task: re-verify
      // its origin, focus it, and insert only while it holds focus. Unlike
      // Playwright fill, which can fall back to page-level keyboard input at
      // whatever has focus, the text can never land in another element.
      markProtectedPage(page);
      const result = await handle.evaluate(writeBoundText, { want: text, origin: target.origin });
      if (result !== 'filled' && result !== 'mismatch') throw refused();
      return { filled: result === 'filled', kind: 'text' };
    } finally {
      await handle.dispose().catch(() => {});
    }
  };
}
