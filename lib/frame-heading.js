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

// Check each embedding document separately, including sandboxed frames.
async function localEmbeddings(frame, spec) {
  for (let child = frame; child.parentFrame(); child = child.parentFrame()) {
    const host = await child.frameElement();
    try {
      const local = await host.evaluate((node, page) => {
        if (!node.isConnected || node.getRootNode() !== document || !node.getClientRects().length ||
            getComputedStyle(node).visibility !== 'visible') return false;
        for (let el = node; el; el = el.parentElement) {
          if (el.matches('[data-shared],[data-global],[data-universal],[data-popup],.shared,.global,.universal,dialog,summary,[inert],[hidden],[aria-hidden=true]') ||
              (el.hasAttribute('data-page') && el.dataset.page !== page)) return false;
        }
        return true;
      }, spec.page);
      if (!local) return false;
    } finally {
      await host.dispose();
    }
  }
  return resolveFrame(frame.page(), spec) === frame;
}

// Runs synchronously in the exact document. Never re-resolve an old handle
// against a new node, use a coordinate fallback, or manufacture a tabindex.
function checkHeading({ spec, previous, activate, afterClick }) {
  const { id, page, text, frames } = spec;
  const nodes = document.querySelectorAll(`#${CSS.escape(id)}`);
  const node = nodes[0];
  if (location.href !== frames.at(-1) || nodes.length !== 1 || node.id !== id ||
      !node.matches('h1,h2,h3,h4,h5,h6,p') || node.innerText !== text || node.textContent !== text ||
      node.closest('a,button,form,label,summary,[role],[inert],[hidden],[aria-hidden=true]') ||
      node.parentElement?.closest('[contenteditable]') || (!afterClick && node.hasAttribute('contenteditable')) ||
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
  if (activate) {
    const wasFocused = document.hasFocus() && document.activeElement === node;
    const wasEditable = node.isContentEditable;
    node.click();
    return { wasFocused, wasEditable };
  }
  if (!previous) return chain;
  const selection = window.getSelection();
  const focused = document.hasFocus() && document.activeElement === node;
  const selectionFocused = !!selection?.isCollapsed && node.contains(selection.focusNode);
  return { focused, selectionFocused,
    editableFocused: focused && node.isContentEditable && selectionFocused,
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
    if (!await localEmbeddings(frame, spec)) return refused;
    let before;
    if (ref) {
      acted = true;
      before = await frame.evaluate(checkHeading, { spec, previous: handle, activate: true });
      if (!before) return refused;
    }
    const proof = await frame.evaluate(checkHeading, { spec, previous: handle, afterClick: !!ref });
    if (!proof || !await localEmbeddings(frame, spec)) throw new Error('stale');
    // A pre-existing caret or active element cannot prove the click worked.
    if (ref) {
      const success = (!before.wasFocused && proof.focused) || (!before.wasEditable && proof.editableFocused);
      return { success, clicked: true, ...proof };
    }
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