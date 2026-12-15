import { describe, test, expect } from '@jest/globals';
import { markProtectedPage, isProtectedPage, redactAriaValues, redactStructureValues, REDACTED_VALUE } from '../../lib/protected-redaction.js';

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

  test('nested content under a field is dropped, select options keep labels without selection', () => {
    const yaml = [
      '- textbox "Note":',
      `  - text: ${TEST_PAN}`,
      '  - paragraph: more',
      '- combobox "Month":',
      '  - option "01"',
      '  - option "03" [selected]',
      '- heading "After" [level=2]',
    ].join('\n');
    const out = redactAriaValues(yaml);
    expect(out).not.toContain(TEST_PAN);
    expect(out).not.toContain('more');
    expect(out).not.toContain('[selected]');
    expect(out).toContain('  - option "03"');
    expect(out).toContain('- heading "After" [level=2]');
  });

  test('a quoted name containing a colon or escaped quote does not hide the value', () => {
    const out = redactAriaValues(`- textbox "Card: \\"number\\"" [e9]: "${TEST_PAN}"`);
    expect(out).not.toContain(TEST_PAN);
  });

  test('structure field values and selected options are removed', () => {
    const structure = {
      forms: [{ fields: [
        { label: 'Name on card', value: 'Synthetic Name' },
        { label: 'Month', tag: 'select', value: '03', options: [{ label: '03', value: '03', selected: true }] },
        { label: 'Card', type: 'text' },
      ] }],
      tables: [],
    };
    const out = redactStructureValues(structure);
    expect(JSON.stringify(out)).not.toContain('Synthetic Name');
    expect(JSON.stringify(out)).not.toContain('"selected"');
    expect(out.forms[0].fields.every(field => field.valueRedacted === true)).toBe(true);
    expect(out.forms[0].fields[1].options).toEqual([{ label: '03', value: '03' }]);
    expect(redactStructureValues(null)).toBeNull();
  });
});
