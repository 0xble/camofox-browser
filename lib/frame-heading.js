import { randomUUID } from 'node:crypto';

// One short-lived inspection per page, outside the input/vault ref table.
const pending = new WeakMap();
const refused = { success: false, error: 'No unique current page-local heading' };

function resolveFrame(page, spec) {
  if (!Array.isArray(spec.frames) || !spec.frames.length || spec.frames.length > 8 ||
      ![spec.top, ...spec.frames, spec.page, spec.id, spec.text].every(
        x => typeof x === 'string' && x.trim() && x.length <= 4096) || page.url() !== spec.top) return;
  let frame = page.mainFrame();
  for (const url of spec.frames) {
    const matches = frame.childFrames().filter(child => child.url() === url);
    if (matches.length !== 1) return;
    frame = matches[0];
  }
  return frame;
}

// Runs synchronously in the exact document. Never re-resolve an old handle
// against a new node, use a coordinate fallback, or manufacture a tabindex.
function checkHeading({ spec, previous, activate, prepare }) {
  const { id, page, text, frames } = spec;
  const nodes = document.querySelectorAll(`#${CSS.escape(id)}`);
  const node = nodes[0];
  if (location.href !== frames.at(-1) || nodes.length !== 1 || node.id !== id ||
      !node.matches('h1,h2,h3,h4,h5,h6,p') || node.innerText !== text || node.textContent !== text ||
      node.closest('a,button,form,label,[role],[inert],[hidden],[aria-hidden=true],[contenteditable]') ||
      node.querySelector(':not(span,strong,em,b,i,br)') || node.querySelector('[role],[tabindex],[contenteditable]') ||
      !node.getClientRects().length || getComputedStyle(node).visibility !== 'visible') return null;
  const chain = [];
  for (let el = node; el; el = el.parentElement) {
    if (el.matches('[data-shared],[data-global],[data-universal],[data-popup],.shared,.global,.universal,dialog') ||
        (el.hasAttribute('data-page') && el.dataset.page !== page)) return null;
    chain.push(el);
  }
  const sections = chain.filter(el => el.matches('section'));
  if (sections.length !== 1 || sections[0].dataset.page !== page ||
      document.querySelectorAll(`section[data-page="${CSS.escape(page)}"]`).length !== 1) return null;
  if (previous && (previous.length !== chain.length || previous.some((el, i) => el !== chain[i]))) return null;
  if (prepare) {
    // Static text has no DOM focus target. Set a collapsed selection, not
    // an editable range. Read back its focus node separately after click.
    window.focus();
    if (!node.isConnected || node.innerText !== text) return null;
    window.getSelection().collapse(node, 0);
    return true;
  }
  if (activate) {
    node.click();
    return true;
  }
  if (!previous) return chain;
  const selection = window.getSelection();
  return { focused: document.hasFocus() && document.activeElement === node,
    selectionFocused: document.hasFocus() && document.activeElement === document.body &&
      selection.isCollapsed && selection.focusNode === node,
    ancestry: chain.map(el => ({ tag: el.localName, id: el.id, page: el.dataset.page })) };
}

export async function frameHeading(page, { heading, ref }) {
  const old = pending.get(page);
  old?.release();
  if (ref !== undefined && (!old || ref !== old.ref || heading !== undefined)) {
    await old?.handle.dispose().catch(() => {});
    return refused;
  }
  const spec = ref === undefined ? heading : old.spec;
  let handle = old?.handle;
  let acted = false;
  try {
    if (ref === undefined) {
      await handle?.dispose().catch(() => {});
      handle = null;
    }
    const frame = spec && resolveFrame(page, spec);
    if (!frame || (ref && frame !== old.frame)) return refused;
    if (!ref) handle = await frame.evaluateHandle(checkHeading, { spec });
    if (!handle || !await handle.evaluate(value => Array.isArray(value))) return refused;
    if (resolveFrame(page, spec) !== frame) return refused;
    if (ref) {
      if (!await frame.evaluate(checkHeading, { spec, previous: handle, prepare: true }) ||
          resolveFrame(page, spec) !== frame) return refused;
      acted = true;
      if (!await frame.evaluate(checkHeading, { spec, previous: handle, activate: true })) return refused;
    }
    const proof = await frame.evaluate(checkHeading, { spec, previous: handle });
    if (!proof || resolveFrame(page, spec) !== frame) throw new Error('stale');
    if (ref) return { success: proof.focused || proof.selectionFocused, clicked: true, ...proof };
    const token = `@heading-${randomUUID()}`;
    const entry = { frame, spec, ref: token, handle, release };
    function release() {
      clearTimeout(timer);
      page.off('framenavigated', expire);
      page.off('framedetached', expire);
      page.off('close', expire);
      pending.delete(page);
    }
    function expire() {
      release();
      entry.handle.dispose().catch(() => {});
    }
    const timer = setTimeout(expire, 30000);
    timer.unref();
    page.on('framenavigated', expire);
    page.on('framedetached', expire);
    page.on('close', expire);
    pending.set(page, entry);
    handle = null;
    return { success: true, ref: token, ...proof, top: spec.top, frames: spec.frames };
  } catch {
    return acted ? { success: false, error: 'Click outcome unknown. Inspect again before any action.' } : refused;
  } finally {
    await handle?.dispose().catch(() => {});
  }
}