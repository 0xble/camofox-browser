// Pages that have received a protected write. Snapshot text, page structure,
// and the tab:snapshot event for such a page never carry form-field values:
// the accessibility tree renders a textbox's current value inline, so a card
// number written by protected type would otherwise come straight back out.
const protectedPages = new WeakSet();

export const REDACTED_VALUE = '[redacted]';

export function markProtectedPage(page) {
  protectedPages.add(page);
}

export function isProtectedPage(page) {
  return !!page && protectedPages.has(page);
}

// Roles whose aria-snapshot line can carry a user-entered value.
const VALUE_ROLES = 'textbox|searchbox|spinbutton|combobox';
const VALUE_LINE = new RegExp(`^(\\s*)(-\\s+(?:${VALUE_ROLES})(?:\\s+"(?:[^"\\\\]|\\\\.)*")?(?:\\s+\\[[^\\]]*\\])*):(.*)$`, 'i');

/**
 * Replace every inline field value in aria-snapshot YAML, and drop any text
 * nested under a value-bearing role (contenteditable fields render their
 * content as children). Option lists under a native select stay visible.
 */
export function redactAriaValues(yaml) {
  if (!yaml) return yaml;
  const out = [];
  let nestedUnder = null;
  for (const line of yaml.split('\n')) {
    const indent = line.match(/^\s*/)[0].length;
    if (nestedUnder !== null) {
      if (indent > nestedUnder) {
        // Option labels stay; which one is selected is the field's value.
        if (/^\s*-\s+option\b/i.test(line)) out.push(line.replace(/\s+\[selected\]/gi, ''));
        continue;
      }
      nestedUnder = null;
    }
    const match = line.match(VALUE_LINE);
    if (!match) { out.push(line); continue; }
    const [, lead, head, rest] = match;
    if (rest.trim()) out.push(`${lead}${head}: "${REDACTED_VALUE}"`);
    else { out.push(`${lead}${head}:`); nestedUnder = lead.length; }
  }
  return out.join('\n');
}

/** Copy of extractPageStructure output with every field value removed. */
export function redactStructureValues(structure) {
  if (!structure || !Array.isArray(structure.forms)) return structure;
  return {
    ...structure,
    forms: structure.forms.map(form => ({
      ...form,
      fields: (form.fields || []).map(field => {
        const { value: _value, options, ...rest } = field;
        const redacted = { ...rest, valueRedacted: true };
        if (Array.isArray(options)) redacted.options = options.map(({ selected: _selected, ...option }) => option);
        return redacted;
      }),
    })),
  };
}
