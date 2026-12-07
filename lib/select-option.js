/**
 * The unique enabled option matching `text` by value or label, tolerating the
 * shapes card and date selects use: zero padding ("1" = "01"), 2- vs 4-digit
 * years ("27" = "2027"), leading numbers ("01 - Jan"), and month names.
 * Runs in the page, so it must stay self-contained.
 */
export function uniqueOptionValue(el, text) {
  if (!el || el.tagName !== 'SELECT' || typeof text !== 'string') return null;
  const want = text.trim();
  if (!want) return null;
  const n = /^\d{1,4}$/.test(want) ? Number(want) : null;
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const matches = candidate => {
    const c = String(candidate || '').trim();
    if (!c) return false;
    if (n === null) return c.toLowerCase() === want.toLowerCase();
    if (/^\d{1,4}$/.test(c)) {
      const m = Number(c);
      return m === n || (want.length === 2 && c.length === 4 && m % 100 === n)
        || (want.length === 4 && c.length === 2 && n % 100 === m);
    }
    const lead = c.match(/^(\d{1,4})(?!\d)/);
    if (lead) return Number(lead[1]) === n;
    return n >= 1 && n <= 12 && c.toLowerCase().startsWith(months[n - 1]);
  };
  const hits = [...el.options].filter(o => !o.disabled && (matches(o.value) || matches(o.label) || matches(o.text)));
  return hits.length === 1 ? hits[0].value : null;
}

/** Select an option by its accessible label, then its HTML value, then one unambiguous normalized match. */
export async function selectOption(locator, option) {
  // Resolve in the page first: Playwright waits for an absent label or value
  // until its timeout instead of failing fast.
  const value = await locator.evaluate((el, text) => {
    if (el.tagName !== 'SELECT') return null;
    const options = [...el.options];
    const byLabel = options.find(o => o.label === text || o.text.trim() === text);
    if (byLabel) return byLabel.value;
    if (options.some(o => o.value === text)) return text;
    return null;
  }, option).catch(() => null);
  if (typeof value === 'string') return locator.selectOption({ value });
  const normalized = await locator.evaluate(uniqueOptionValue, option).catch(() => null);
  if (typeof normalized === 'string') return locator.selectOption({ value: normalized });
  // Preserve Playwright's own error (and its wait for late options) for everything else.
  return locator.selectOption({ label: option });
}

/** Whether the locator targets a native <select>. */
export async function isNativeSelect(locator) {
  return locator.evaluate(el => el.tagName === 'SELECT');
}
