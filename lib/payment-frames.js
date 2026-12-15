import { randomUUID } from 'node:crypto';
import { assertUntracedContext, reserveUntracedContext } from './context-tracing.js';
import { markProtectedPage } from './protected-redaction.js';

// Exact HTTPS origins only. These host Stripe Elements, Braintree Hosted Fields,
// Adyen Secured Fields, Worldpay (Vantiv) eProtect iframes, and Google Payments
// embedded instruments; caller-supplied origins never expand this list.
export const PAYMENT_FRAME_ORIGINS = Object.freeze([
  'https://js.stripe.com',
  'https://assets.braintreegateway.com',
  'https://checkoutshopper-live.adyen.com',
  'https://checkoutshopper-test.adyen.com',
  'https://request.eprotect.vantivcnp.com',
  'https://payments.google.com',
]);

// Merchant-pinned processor chains for protected single-field entry only. Each
// chain lists the exact frame origins from the merchant page down to the card
// field, outermost first. These origins are trusted solely under the named
// merchant and solely along that path (or a prefix of it); they never join
// PAYMENT_FRAME_ORIGINS, discovery, or frame evaluation. Verified live chains:
// Zoom billing embeds Zuora's hosted page (z_hppm_iframe) directly; Uber for
// Business embeds payments.uber.com, which nests its own hosted-field frames
// served from Uber's CloudFront distribution.
export const MERCHANT_PAYMENT_CHAINS = Object.freeze({
  'https://zoom.us': Object.freeze([
    Object.freeze(['https://www.zuora.com']),
  ]),
  'https://business.uber.com': Object.freeze([
    Object.freeze(['https://payments.uber.com', 'https://d2rncz2hcm43rl.cloudfront.net']),
  ]),
});

/** True when `origins` (outermost first, non-empty) is a prefix of one of `chains`. */
export function onPinnedChain(origins, chains = []) {
  return origins.length > 0 && chains.some(chain => origins.length <= chain.length
    && origins.every((origin, i) => origin === chain[i]));
}

// A processor may nest its card fields inside its own frames (Google Payments
// opens add_instrument inside the embedded billing frame). Every frame between
// the merchant document and the target must be an allowed processor origin.
const MAX_PROCESSOR_DEPTH = 3;
const MAX_DISCOVERED_FRAMES = 64;

function frameUrlOrigin(frame) {
  try { return new URL(frame.url()).origin; } catch { return null; }
}

/** Frames strictly between `main` and `frame`, outermost first; null when `frame` is not under `main`. */
export function frameAncestry(frame, main) {
  const chain = [];
  for (let parent = frame.parentFrame(); parent; parent = parent.parentFrame()) {
    if (parent === main) return chain;
    chain.unshift(parent);
  }
  return null;
}

/** The recorded ancestry is unchanged, attached, and still on allowed processor origins. */
export function ancestryIntact(frame, main, chain, allowed) {
  if (frame.isDetached()) return false;
  const current = frameAncestry(frame, main);
  return !!current && current.length === chain.length
    && current.every((f, i) => f === chain[i] && !f.isDetached() && allowed.has(frameUrlOrigin(f)));
}

async function sandboxed(frame) {
  const element = await frame.frameElement();
  try {
    return await element.evaluate(el => el.hasAttribute('sandbox'));
  } finally {
    await element.dispose();
  }
}

/**
 * The frame's live document origin when its URL and document agree on one of
 * `candidates` and its element is not sandboxed; otherwise null. Sandbox flags
 * pass to nested frames, so every ancestor between the page and a target must
 * pass this, not only the target.
 */
export async function frameDocumentOrigin(frame, candidates) {
  const urlOrigin = frame && !frame.isDetached() ? frameUrlOrigin(frame) : null;
  if (!candidates.has(urlOrigin)) return null;
  try {
    if (await sandboxed(frame)) return null;
    const origin = await frame.evaluate(() => (window.origin === location.origin ? location.origin : null));
    return origin === urlOrigin ? origin : null;
  } catch {
    return null;
  }
}

/** Allowed processor frames under `main`, breadth first, each reached only through allowed processor frames. */
export function processorFrameCandidates(main, allowed) {
  const found = [];
  let level = main.childFrames();
  for (let depth = 0; depth < MAX_PROCESSOR_DEPTH && level.length && found.length < MAX_DISCOVERED_FRAMES; depth++) {
    const next = [];
    for (const frame of level) {
      if (found.length >= MAX_DISCOVERED_FRAMES) break;
      if (!allowed.has(frameUrlOrigin(frame))) continue;
      found.push(frame);
      next.push(...frame.childFrames());
    }
    level = next;
  }
  return found;
}

function denied() {
  const error = new Error('Payment frame binding is invalid or stale; rediscover frames.');
  error.code = 'payment_frame_binding';
  return error;
}

export function exactOrigin(value) {
  if (typeof value !== 'string') throw denied();
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.origin !== value) throw denied();
  return value;
}

// Dependency injection is deliberately module-only, not HTTP/config/env input.
// Local synthetic-browser tests inject their ephemeral processor origin here.
export function createPaymentFrames({ allowedOrigins = PAYMENT_FRAME_ORIGINS } = {}) {
  const allowed = new Set(allowedOrigins);
  const pages = new WeakMap();
  const epochs = new WeakMap();

  function watch(page) {
    if (epochs.has(page)) return;
    epochs.set(page, 0);
    const invalidate = frame => {
      const binding = pages.get(page);
      if (frame !== page.mainFrame() && ![...binding?.frames?.values() || []].some(record => record.frame === frame)) return;
      epochs.set(page, epochs.get(page) + 1);
      void clear(page);
    };
    page.on('framenavigated', invalidate);
    page.on('framedetached', invalidate);
    page.on('close', () => { void clear(page); });
  }

  async function clear(page) {
    const old = pages.get(page);
    pages.delete(page);
    if (old) await Promise.allSettled([
      old.merchantDocument.dispose(),
      ...[...old.frames.values()].map(record => record.document.dispose()),
    ]);
  }

  async function discover(page, merchantOrigin) {
    exactOrigin(merchantOrigin);
    watch(page);
    await clear(page);
    const epoch = epochs.get(page);
    const main = page.mainFrame();
    const merchantDocument = await main.evaluateHandle(() => document);
    const frames = new Map();
    try {
      if (!await merchantDocument.evaluate((doc, origin) => doc === document && location.origin === origin, merchantOrigin)) throw denied();
      // Breadth-first order verifies each ancestor before its descendants.
      const verified = new Set();
      for (const frame of processorFrameCandidates(main, allowed)) {
        let document;
        try {
          const chain = frameAncestry(frame, main);
          if (!chain || !chain.every(ancestor => verified.has(ancestor)) || await sandboxed(frame)) continue;
          document = await frame.evaluateHandle(() => window.document);
          const origin = await document.evaluate(doc => doc === window.document && window.origin === location.origin ? location.origin : null);
          if (!allowed.has(origin) || !ancestryIntact(frame, main, chain, allowed)) {
            await document.dispose();
            continue;
          }
          verified.add(frame);
          frames.set(randomUUID(), { frame, document, origin, chain });
        } catch {
          await document?.dispose().catch(() => {});
        }
      }
      if (!await merchantDocument.evaluate((doc, origin) => doc === document && location.origin === origin, merchantOrigin)) throw denied();
      if (epochs.get(page) !== epoch) throw denied();
      pages.set(page, { main, merchantDocument, merchantOrigin, frames, epoch });
      return [...frames].map(([frame_id, { origin }]) => ({ frame_id, origin }));
    } catch {
      await Promise.allSettled([merchantDocument.dispose(), ...[...frames.values()].map(record => record.document.dispose())]);
      throw denied();
    }
  }

  async function evaluate(page, { frameId, expression, merchantOrigin, frameOrigin }) {
    try {
      assertUntracedContext(page.context());
      exactOrigin(merchantOrigin);
      exactOrigin(frameOrigin);
      if (typeof expression !== 'string' || !expression.trim()) throw denied();
      const binding = pages.get(page);
      const record = binding?.frames.get(frameId);
      if (!record || binding.epoch !== epochs.get(page) || binding.merchantOrigin !== merchantOrigin || record.origin !== frameOrigin || !allowed.has(frameOrigin)) throw denied();
      if (binding.main !== page.mainFrame() || !ancestryIntact(record.frame, binding.main, record.chain, allowed)) throw denied();
      if (!await binding.merchantDocument.evaluate((doc, origin) => doc === document && location.origin === origin, merchantOrigin)) throw denied();
      // Evaluate against the captured document handle, not a fresh frame context.
      // Identity + origin check and synchronous write share one JS execution task.
      // A navigation destroys this context; a same-URL reload cannot reuse it.
      reserveUntracedContext(page.context());
      markProtectedPage(page);
      return await record.document.evaluate((doc, { origin, expression }) => {
        if (doc !== document || location.origin !== origin || window.origin !== origin || window.parent === window) throw new Error('Payment frame binding refused');
        return (0, eval)(expression);
      }, { origin: frameOrigin, expression });
    } catch {
      // Playwright exceptions may include the expression, result, or input value.
      // Never propagate them into route logging, plugins, telemetry, or the client.
      throw denied();
    }
  }

  return { discover, evaluate };
}
