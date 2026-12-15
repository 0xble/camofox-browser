// Pages that have received a protected write or secret evaluation. Snapshot
// text, page structure, screenshots and the tab:snapshot event for such a page
// never carry form-field values: the accessibility tree renders a text
// control's current value inline, so a card number written by protected type
// would otherwise come straight back out.
const protectedPages = new WeakSet();

export const REDACTED_VALUE = '[redacted]';

export function markProtectedPage(page) {
  protectedPages.add(page);
}

export function isProtectedPage(page) {
  return !!page && protectedPages.has(page);
}

// Roles Playwright renders with a user-entered value (input/textarea value, or
// the selected option of a combobox).
// A native multi-select or sized select renders as a listbox of options.
const VALUE_ROLES = new Set(['textbox', 'searchbox', 'spinbutton', 'combobox', 'listbox', 'slider']);
// A card-number-shaped digit run (13-19 digits, optional single space or dash
// separators), scrubbed from every protected line as a backstop.
const PAN_LIKE = /\d(?:[ -]?\d){12,18}/g;

/**
 * Split one aria-snapshot line into its list prefix, raw YAML key, role, and
 * the text after the key's colon (null when there is none). Playwright
 * single-quotes a key that needs quoting, doubling inner quotes; an unquoted
 * key never contains ": ", so its first ": " (or a trailing ":") ends it.
 */
function splitLine(line) {
  const head = line.match(/^(\s*)-\s+/);
  if (!head) return null;
  const body = line.slice(head[0].length);
  let keyEnd, key;
  if (body.startsWith("'")) {
    let i = 1;
    while (i < body.length) {
      if (body[i] === "'" && body[i + 1] === "'") { i += 2; continue; }
      if (body[i] === "'") break;
      i++;
    }
    keyEnd = i + 1;
    key = body.slice(1, i).replace(/''/g, "'");
  } else {
    const colon = body.search(/:(\s|$)/);
    keyEnd = colon < 0 ? body.length : colon;
    key = body.slice(0, keyEnd);
  }
  const rest = body.slice(keyEnd);
  return {
    indent: head[1].length,
    prefix: head[0],
    rawKey: body.slice(0, keyEnd),
    role: key.match(/^([a-z]+)/i)?.[1]?.toLowerCase() || null,
    value: rest.startsWith(':') ? rest.slice(1).trim() : null,
  };
}

/**
 * Text scrubber for a protected page: replaces card-number-shaped runs and
 * every exact live field value in `secrets` (see liveFieldValues).
 */
export function scrubber(secrets = []) {
  const escape = v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exact = [...new Set(secrets)].filter(v => typeof v === 'string' && v.length >= 3).sort((a, b) => b.length - a.length);
  const pattern = exact.length ? new RegExp(exact.map(escape).join('|'), 'g') : null;
  const isWord = ch => !!ch && /[A-Za-z0-9]/.test(ch);
  // Every occurrence is replaced, inside other text too, except within a
  // Camofox ref token such as e123, which is server protocol, not page text.
  const replaceValues = text => text.replace(pattern, (match, offset) => {
    let start = offset, end = offset + match.length;
    while (isWord(text[start - 1])) start--;
    while (isWord(text[end])) end++;
    return /^e\d+$/.test(text.slice(start, end)) ? match : REDACTED_VALUE;
  });
  return text => {
    if (typeof text !== 'string' || !text) return text;
    const out = pattern ? replaceValues(text) : text;
    return out.replace(PAN_LIKE, REDACTED_VALUE);
  };
}

/**
 * Structural value redaction for aria-snapshot YAML. Adds, removes and
 * renames nothing, so ref annotation (role + name + occurrence) still lines
 * up: the inline value of a value-bearing role, and every inline value nested
 * under one, becomes "[redacted]", and option selection under it is removed.
 * Names and other text are scrubbed afterwards by scrubDeep on the final
 * response, whatever role Playwright rendered a value under.
 */
export function redactAriaValues(yaml) {
  if (!yaml) return yaml;
  let valueDepth = null;
  return yaml.split('\n').map(line => {
    const parts = splitLine(line);
    if (!parts) return line;
    if (valueDepth !== null && parts.indent <= valueDepth) valueDepth = null;
    const nested = valueDepth !== null;
    if (!VALUE_ROLES.has(parts.role) && !nested) return line;
    if (!nested) valueDepth = parts.indent;
    if (parts.role === 'option') return line.replace(/\s+\[selected\]/gi, '');
    return parts.value ? `${parts.prefix}${parts.rawKey}: "${REDACTED_VALUE}"` : line;
  }).join('\n');
}

/**
 * Deep copy of a JSON response with every string, and every object key,
 * scrubbed of card-number-shaped runs and exact live field values. Nothing is
 * exempt by shape: a server-captured screenshot is detached by the caller
 * before scrubbing (see protectedView in server.js).
 */
export function scrubDeep(value, secrets = [], { pageNumbers = false } = {}) {
  const scrub = scrubber(secrets);
  // With pageNumbers (an evaluate or extract result, where every number came
  // from the page), a number equal to a digit-only live value is redacted,
  // including one that lost leading zeros ("042" read back as 42). Route
  // bodies leave server counters such as refsCount alone.
  const numeric = new Set(pageNumbers ? secrets.filter(v => typeof v === 'string' && v.length >= 3 && /^\d+$/.test(v)).flatMap(v => [v, String(Number(v))]) : []);
  const walk = node => {
    if (typeof node === 'string') return scrub(node);
    // A card number parsed into a number is still a card number.
    if (typeof node === 'number' && Number.isFinite(node)
      && (numeric.has(String(node)) || new RegExp(`^(?:${PAN_LIKE.source})$`).test(String(node)))) return REDACTED_VALUE;
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object' && Object.getPrototypeOf(node) === Object.prototype) {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [scrub(k), walk(v)]));
    }
    return node;
  };
  return walk(value);
}

// Codes the server itself assigns; their message and status metadata are
// server-authored, never page text.
const SERVER_ERROR_CODES = new Set(['tab_busy', 'tab_handed_off', 'tab_wedged', 'tab_destroyed', 'operation_timeout', 'request_timeout', 'page_crashed', 'stale_refs']);

// A fixed, page-free message per error class, so routing by message
// (timeouts, closed contexts, crashes, navigation races) is unchanged.
const CLASS_MESSAGES = [
  [/Target page, context or browser has been closed|browser has been closed|Context closed|Browser closed/, 'Target page, context or browser has been closed'],
  [/Page crashed|Target crashed|crashed page/, 'Page crashed'],
  [/Execution context was destroyed|Cannot find context with specified id|Frame was detached|Navigation interrupted|is interrupted by another navigation|NS_ERROR_NET_INTERRUPT|NS_BINDING_ABORTED/, 'Execution context was destroyed'],
  [/timed out after|Timeout [\s\S]*exceeded/, 'Evaluation timed out after its deadline'],
];

/**
 * Error safe to log, emit to plugins, or return for a page holding protected
 * input, without reading the page again. A server-coded error passes through
 * unchanged. Anything else may quote page text, so its message is replaced
 * by a fixed one for its class and its stack is dropped.
 */
export function protectedPageError(err) {
  if (err && SERVER_ERROR_CODES.has(err.code)) return err;
  const message = String(err?.message ?? '');
  const fixed = CLASS_MESSAGES.find(([test]) => test.test(message))?.[1] ?? 'Evaluation failed on a page holding protected input.';
  const safe = new Error(fixed);
  if (typeof err?.name === 'string' && /^[A-Za-z]+Error$/.test(err.name)) safe.name = err.name;
  return safe;
}

/**
 * Current values of every text-entry input and textarea in every frame,
 * held only in this process to scrub outbound text; never returned or logged.
 */
export async function liveFieldValues(page) {
  const frames = page.frames();
  const values = await Promise.all(frames.map(frame => frame.evaluate(() => {
    const selector = 'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="button"]):not([type="submit"]):not([type="reset"]), textarea';
    const out = [];
    // Open shadow roots too: hosted fields often render their input in one.
    const visit = root => {
      for (const el of root.querySelectorAll(selector)) if (el.value) out.push(el.value);
      for (const el of root.querySelectorAll('[contenteditable]:not([contenteditable="false"])')) if (el.textContent) out.push(el.textContent.trim());
      for (const el of root.querySelectorAll('*')) if (el.shadowRoot) visit(el.shadowRoot);
    };
    visit(document);
    return out;
  }).catch(() => [])));
  return values.flat();
}

/** Copy of extractPageStructure output with field values, selection and secrets removed. */
export function redactStructureValues(structure, secrets = []) {
  if (!structure) return structure;
  const scrub = scrubber(secrets);
  const scrubRows = rows => (rows || []).map(row => (Array.isArray(row) ? row.map(scrub) : row));
  return {
    ...structure,
    forms: Array.isArray(structure.forms) ? structure.forms.map(form => ({
      ...form,
      label: scrub(form.label),
      fields: (form.fields || []).map(field => {
        const { value: _value, options, ...rest } = field;
        const redacted = { ...rest, label: scrub(rest.label), valueRedacted: true };
        if (Array.isArray(options)) redacted.options = options.map(({ selected: _selected, ...option }) => option);
        return redacted;
      }),
      submitControls: (form.submitControls || []).map(control => ({ ...control, label: scrub(control.label) })),
    })) : structure.forms,
    tables: Array.isArray(structure.tables)
      ? structure.tables.map(table => ({
        ...table,
        label: scrub(table.label),
        headers: (table.headers || []).map(scrub),
        columns: (table.columns || []).map(scrub),
        rows: scrubRows(table.rows),
      }))
      : structure.tables,
    evidenceLimits: Array.isArray(structure.evidenceLimits)
      ? structure.evidenceLimits.map(limit => ({ ...limit, tableLabel: scrub(limit.tableLabel), availableDimensions: (limit.availableDimensions || []).map(scrub) }))
      : structure.evidenceLimits,
  };
}

/** Copy of extractTableRows output with card-number-shaped runs and secrets removed. */
export function redactTableRows(table, secrets = []) {
  if (!table) return table;
  const scrub = scrubber(secrets);
  return {
    ...table,
    label: scrub(table.label),
    fields: (table.fields || []).map(scrub),
    rows: (table.rows || []).map(row => (Array.isArray(row) ? row.map(scrub) : row)),
  };
}

// Every value-bearing control, masked in each frame of a protected page.
const MASK_ATTR = 'data-camofox-protected-mask';
const MASK_SELECTOR = `input:not([type="hidden"]), textarea, select, [contenteditable]:not([contenteditable="false"]), [${MASK_ATTR}]`;

// Runs in one frame: marks every element whose own text holds a value of a
// field in that same frame, or a card-number-shaped run (a page that mirrors
// a field into visible text). Values never leave their own frame.
function markMirroredText({ attr, panSource }) {
  const pan = new RegExp(panSource);
  const roots = [document];
  const values = [];
  for (let i = 0; i < roots.length; i++) {
    for (const el of roots[i].querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
      if ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && el.value && el.value.length >= 3) values.push(el.value);
    }
  }
  for (const root of roots) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.nodeValue || '';
      if (pan.test(text) || values.some(v => text.includes(v))) node.parentElement?.setAttribute(attr, '');
    }
  }
}

function unmarkMirroredText(attr) {
  const roots = [document];
  for (let i = 0; i < roots.length; i++) {
    for (const el of roots[i].querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
      el.removeAttribute(attr);
    }
  }
}

/**
 * PNG screenshot; on a protected page every value-bearing control, and any
 * text that mirrors a field value or a card number, in every frame is painted
 * over, since the pixels would otherwise show what the redacted text hides.
 * Protection is re-checked after an unmasked capture, so a write that starts
 * while it is in flight forces a masked retake.
 */
// Masked captures of one page run one at a time: they share the DOM mask
// marker, so an overlapping capture's cleanup must not unmask another's.
const maskQueues = new WeakMap();

export async function screenshotPage(page, options = {}) {
  const masked = () => {
    const run = (maskQueues.get(page) || Promise.resolve()).then(maskedCapture, maskedCapture);
    maskQueues.set(page, run.catch(() => {}));
    return run;
  };
  const maskedCapture = async () => {
    const frames = page.frames();
    await Promise.all(frames.map(frame => frame.evaluate(markMirroredText, { attr: MASK_ATTR, panSource: PAN_LIKE.source }).catch(() => {})));
    try {
      return await page.screenshot({
        type: 'png', ...options, mask: frames.map(frame => frame.locator(MASK_SELECTOR)), maskColor: '#000000',
      });
    } finally {
      await Promise.all(frames.map(frame => frame.evaluate(unmarkMirroredText, MASK_ATTR).catch(() => {})));
    }
  };
  if (isProtectedPage(page)) return masked();
  const plain = await page.screenshot({ type: 'png', ...options });
  return isProtectedPage(page) ? masked() : plain;
}
