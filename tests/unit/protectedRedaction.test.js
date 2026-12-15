import { describe, test, expect } from '@jest/globals';
import { markProtectedPage, isProtectedPage, redactAriaValues, redactStructureValues, redactTableRows, scrubDeep, protectedPageError, REDACTED_VALUE } from '../../lib/protected-redaction.js';
import { annotateAriaSnapshotRefs } from '../../lib/aria-annotate.js';

// Synthetic test card only (a public processor test number); never a real card.
const TEST_PAN = '4111111111111111';

describe('protected page redaction', () => {
  test('only marked pages are protected', () => {
    const page = {};
    expect(isProtectedPage(page)).toBe(false);
    expect(isProtectedPage(null)).toBe(false);
    markProtectedPage(page);
    expect(isProtectedPage(page)).toBe(true);
    expect(isProtectedPage({})).toBe(false);
  });

  test('inline field values are replaced and refs survive', () => {
    const yaml = [
      '- text: Card number',
      `- textbox "Card number" [e3]: "${TEST_PAN}"`,
      '- textbox "Security code": 123',
      `- searchbox [e4]: ${TEST_PAN}`,
      '- spinbutton "Year": "2031"',
      '- button "Pay" [e5]',
      '- textbox "Empty"',
    ].join('\n');
    const out = redactAriaValues(yaml);
    expect(out).not.toContain(TEST_PAN);
    expect(out).not.toContain('123');
    expect(out).not.toContain('2031');
    expect(out).toContain(`- textbox "Card number" [e3]: "${REDACTED_VALUE}"`);
    expect(out).toContain('- button "Pay" [e5]');
    expect(out).toContain('- textbox "Empty"');
    expect(out).toContain('- text: Card number');
  });

  test('nested values under a field are redacted in place, options lose selection', () => {
    const yaml = [
      '- textbox "Note":',
      `  - text: ${TEST_PAN}`,
      '  - paragraph: more',
      '- combobox "Month":',
      '  - option "01"',
      '  - option "03" [selected]',
      '- slider "Amount": "42"',
      '- heading "After" [level=2]',
    ].join('\n');
    const out = redactAriaValues(yaml);
    expect(out.split('\n')).toHaveLength(yaml.split('\n').length);
    expect(out).not.toContain(TEST_PAN);
    expect(out).not.toContain('more');
    expect(out).not.toContain('42');
    expect(out).not.toContain('[selected]');
    expect(out).toContain('  - option "03"');
    expect(out).toContain('- heading "After" [level=2]');
  });

  test('a whole-key single-quoted line (name with ": ") is still redacted', () => {
    const line = `- 'textbox "Card number: required" [e7]': "${TEST_PAN}"`;
    const out = redactAriaValues(line);
    expect(out).toBe(`- 'textbox "Card number: required" [e7]': "${REDACTED_VALUE}"`);
    expect(redactAriaValues(`- 'textbox "It''s: the card"': 4242 4242 4242 4242`)).not.toContain('4242');
    expect(redactAriaValues(`- 'textbox "It''s: the card"': 4242 4242 4242 4242`)).toContain(`'textbox "It''s: the card"'`);
  });

  test('scrubDeep removes PAN-like runs and exact live values from names, labels and nested text', () => {
    const body = {
      snapshot: `- button "Use card ${TEST_PAN}" [e2]\n- paragraph: Order 12345 total`,
      actionables: [{ ref: 'e2', label: 'Code ABC-777-XYZ', role: 'button' }],
      refsCount: 3,
    };
    const out = scrubDeep(body, ['ABC-777-XYZ']);
    expect(JSON.stringify(out)).not.toContain(TEST_PAN);
    expect(JSON.stringify(out)).not.toContain('ABC-777-XYZ');
    expect(out.snapshot).toContain('Order 12345 total');
    expect(out.refsCount).toBe(3);
  });

  test('redaction keeps refs on the same controls when nested duplicates exist', () => {
    const raw = ['- textbox "Editor":', '  - button "Bold"', '- button "Bold"', `- textbox "Card" : ${TEST_PAN}`].join('\n');
    const refs = new Map([['e1', { role: 'textbox', name: 'Editor', nth: 0 }], ['e2', { role: 'button', name: 'Bold', nth: 0 }], ['e3', { role: 'button', name: 'Bold', nth: 1 }]]);
    const annotatedRaw = annotateAriaSnapshotRefs(raw, refs).split('\n');
    const annotatedRedacted = annotateAriaSnapshotRefs(redactAriaValues(raw), refs).split('\n');
    for (let i = 0; i < 3; i++) expect(annotatedRedacted[i].match(/\[e\d\]/)?.[0]).toBe(annotatedRaw[i].match(/\[e\d\]/)?.[0]);
  });

  test('a quoted name containing a colon or escaped quote does not hide the value', () => {
    const out = redactAriaValues(`- textbox "Card: \\"number\\"" [e9]: "${TEST_PAN}"`);
    expect(out).not.toContain(TEST_PAN);
  });

  test('structure field values, selection and table card numbers are removed', () => {
    const structure = {
      forms: [{ fields: [
        { label: 'Name on card', value: 'Synthetic Name' },
        { label: 'Month', tag: 'select', value: '03', options: [{ label: '03', value: '03', selected: true }] },
        { label: 'Card', type: 'text' },
      ] }],
      tables: [{ headers: [`H ${TEST_PAN}`], columns: [`H ${TEST_PAN}`], rows: [[`Card ${TEST_PAN}`, 'Order 12345']] }],
    };
    const out = redactStructureValues(structure);
    expect(JSON.stringify(out)).not.toContain('Synthetic Name');
    expect(JSON.stringify(out)).not.toContain('"selected"');
    expect(JSON.stringify(out)).not.toContain(TEST_PAN);
    expect(out.tables[0].rows[0][1]).toBe('Order 12345');
    expect(out.forms[0].fields.every(field => field.valueRedacted === true)).toBe(true);
    expect(out.forms[0].fields[1].options).toEqual([{ label: '03', value: '03' }]);
    expect(redactStructureValues(null)).toBeNull();
    expect(JSON.stringify(redactTableRows({ fields: [TEST_PAN], rows: [[TEST_PAN]] }))).not.toContain(TEST_PAN);
    expect(JSON.stringify(redactStructureValues({ forms: [], tables: [{ rows: [['Nickname: Shadow']] }] }, ['Shadow']))).not.toContain('Shadow');
  });
  test('nothing is exempt by shape: a screenshot-shaped object and object keys are scrubbed', () => {
    const out = scrubDeep({ data: { screenshot: { data: TEST_PAN, mimeType: 'image/png' }, [TEST_PAN]: 1, ['ABC-777-XYZ']: 2 } }, ['ABC-777-XYZ']);
    expect(JSON.stringify(out)).not.toContain(TEST_PAN);
    expect(JSON.stringify(out)).not.toContain('ABC-777-XYZ');
  });

  test('protectedPageError never carries page text and keeps the original classification', () => {
    const page = Object.assign(new Error(`bad ${TEST_PAN} and ABC-777-XYZ`), { name: 'TypeError' });
    const safe = protectedPageError(page);
    expect(safe.name).toBe('TypeError');
    expect(JSON.stringify({ m: safe.message, s: safe.stack })).not.toMatch(/4111|ABC-777-XYZ|bad /);
    const cases = [
      [Object.assign(new Error('Tab is busy'), { code: 'tab_busy', statusCode: 503, retryable: true, recovery: 'retry' }), { code: 'tab_busy', statusCode: 503, recovery: 'retry' }],
      [new Error(`SyntaxError: unexpected token: '}' near ${TEST_PAN}`), { code: 'invalid_expression', statusCode: 400 }],
      [new Error(`User concurrency limit reached ${TEST_PAN}`), { code: 'concurrency_timeout', statusCode: 503, recovery: 'retry' }],
      [new Error(`page.evaluate: Timeout 30000ms exceeded ${TEST_PAN}`), { code: 'operation_timeout', statusCode: 503, recovery: 'retry' }],
      [new Error(`Target page, context or browser has been closed ${TEST_PAN}`), { code: 'session_expired', statusCode: 503 }],
    ];
    for (const [err, want] of cases) {
      const out = protectedPageError(err);
      expect(out).toMatchObject(want);
      expect(out.message).not.toContain(TEST_PAN);
    }
  });

  test('a card number coerced to a number is redacted, ordinary numbers are kept', () => {
    const out = scrubDeep({ data: { card: Number(TEST_PAN.replace(/\D/g, '')), total: 12345 }, refsCount: 3 });
    expect(out.data.card).toBe(REDACTED_VALUE);
    expect(out.data.total).toBe(12345);
    expect(out.refsCount).toBe(3);
    // A leading-zero code read back as a number still matches its field value.
    expect(scrubDeep({ cvc: 42, other: 7 }, ['042'], { pageContent: true }).cvc).toBe(REDACTED_VALUE);
    expect(scrubDeep({ cvc: 42, other: 7 }, ['042'], { pageContent: true }).other).toBe(7);
  });

  test('a short live value is removed from page text but never from refs or server counters', () => {
    const body = { snapshot: '- textbox "CVC" [e123]: x\n- text: Order 12345, code 123', refsCount: 123, nextOffset: 42 };
    const out = scrubDeep(body, ['123', '042']);
    expect(out.snapshot).toContain('[e123]');
    expect(out.snapshot).toContain(`code ${REDACTED_VALUE}`);
    // Inside other page text the value is still removed.
    expect(out.snapshot).toContain(`Order ${REDACTED_VALUE}45`);
    expect(scrubDeep('tok_ABC-777-XYZ_v2 and x9ABC-777-XYZ', ['ABC-777-XYZ'])).not.toContain('ABC-777-XYZ');
    // Raw page results get no ref exemption: a value inside ref-shaped page text is removed.
    expect(scrubDeep({ v: 'e1234' }, ['1234'], { pageContent: true }).v).toBe(`e${REDACTED_VALUE}`);
    expect(scrubDeep({ v: 'e1234' }, ['1234']).v).toBe('e1234');
    expect(out.refsCount).toBe(123);
    expect(out.nextOffset).toBe(42);
  });

  test('listbox option selection is removed (native multi-select and sized select)', () => {
    const raw = ['- listbox \"Expiry month\":', '  - option \"01\"', '  - option \"03\" [selected]', '- button \"Pay\"'].join('\n');
    const out = redactAriaValues(raw);
    expect(out).not.toContain('[selected]');
    expect(out).toContain('- button \"Pay\"');
  });
});
