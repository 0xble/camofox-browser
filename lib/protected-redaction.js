import { INTERACTIVE_ROLES } from './interactive-roles.js';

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
const VALUE_ROLES = new Set(['textbox', 'searchbox', 'spinbutton', 'combobox', 'slider']);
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
 * Redact field values in aria-snapshot YAML without adding, removing or
 * re-keying lines, so refs built from the raw tree annotate the same lines.
 * The inline value of a value-bearing role, and every inline value nested
 * under one, becomes "[redacted]"; option selection under it is removed; any
 * card-number-shaped digit run on any line is replaced.
 */
export function redactAriaValues(yaml) {
  if (!yaml) return yaml;
  let valueDepth = null;
  return yaml.split('\n').map(line => {
    const parts = splitLine(line);
    let out = line;
    if (parts) {
      if (valueDepth !== null && parts.indent <= valueDepth) valueDepth = null;
      const nested = valueDepth !== null;
      if (VALUE_ROLES.has(parts.role) || nested) {
        if (parts.role === 'option') out = line.replace(/\s+\[selected\]/gi, '');
        else if (parts.value) out = `${parts.prefix}${parts.rawKey}: "${REDACTED_VALUE}"`;
        if (!nested && VALUE_ROLES.has(parts.role)) valueDepth = parts.indent;
      }
    }
    // Interactive names stay byte-identical so ref annotation, which matches
    // role + name + occurrence against the raw tree, lands on the same lines.
    if (parts && INTERACTIVE_ROLES.includes(parts.role)) {
      const keyEnd = parts.prefix.length + parts.rawKey.length;
      return out.slice(0, keyEnd) + out.slice(keyEnd).replace(PAN_LIKE, REDACTED_VALUE);
    }
    return out.replace(PAN_LIKE, REDACTED_VALUE);
  }).join('\n');
}

/** Copy of extractPageStructure output with field values and selection removed. */
export function redactStructureValues(structure) {
  if (!structure) return structure;
  const scrub = value => (typeof value === 'string' ? value.replace(PAN_LIKE, REDACTED_VALUE) : value);
  return {
    ...structure,
    forms: Array.isArray(structure.forms) ? structure.forms.map(form => ({
      ...form,
      fields: (form.fields || []).map(field => {
        const { value: _value, options, ...rest } = field;
        const redacted = { ...rest, label: scrub(rest.label), valueRedacted: true };
        if (Array.isArray(options)) redacted.options = options.map(({ selected: _selected, ...option }) => option);
        return redacted;
      }),
    })) : structure.forms,
    tables: Array.isArray(structure.tables)
      ? structure.tables.map(table => ({ ...table, rows: (table.rows || []).map(row => row.map(scrub)) }))
      : structure.tables,
  };
}

/** Copy of extractTableRows output with card-number-shaped runs removed. */
export function redactTableRows(table) {
  if (!table || !Array.isArray(table.rows)) return table;
  return { ...table, rows: table.rows.map(row => row.map(cell => (typeof cell === 'string' ? cell.replace(PAN_LIKE, REDACTED_VALUE) : cell))) };
}

// Every value-bearing control, masked in each frame of a protected page.
const MASK_SELECTOR = 'input:not([type="hidden"]), textarea, select, [contenteditable]:not([contenteditable="false"])';

/**
 * PNG screenshot; on a protected page every value-bearing control in every
 * frame is painted over, since the pixels would otherwise show what the
 * redacted text hides.
 */
export async function screenshotPage(page, options = {}) {
  if (!isProtectedPage(page)) return page.screenshot({ type: 'png', ...options });
  const mask = page.frames().map(frame => frame.locator(MASK_SELECTOR));
  return page.screenshot({ type: 'png', ...options, mask, maskColor: '#000000' });
}
