import { describe, expect, jest, test } from '@jest/globals';
import { selectOption } from '../../lib/select-option.js';

describe('selectOption', () => {
  test('selects the value resolved from the visible option label', async () => {
    const locator = {
      evaluate: jest.fn().mockResolvedValueOnce('out_of_stock'),
      selectOption: jest.fn().mockResolvedValue(['out_of_stock']),
    };
    await expect(selectOption(locator, 'Out of Stock')).resolves.toEqual(['out_of_stock']);
    expect(locator.selectOption).toHaveBeenCalledWith({ value: 'out_of_stock' });
  });

  test('falls back to one normalized match', async () => {
    const locator = {
      evaluate: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce('07'),
      selectOption: jest.fn().mockResolvedValue(['07']),
    };
    await expect(selectOption(locator, '7')).resolves.toEqual(['07']);
    expect(locator.selectOption).toHaveBeenCalledWith({ value: '07' });
  });

  test('leaves unmatched options to Playwright', async () => {
    const error = new Error('did not find some options');
    const locator = {
      evaluate: jest.fn().mockResolvedValue(null),
      selectOption: jest.fn().mockRejectedValue(error),
    };
    await expect(selectOption(locator, 'Missing')).rejects.toBe(error);
    expect(locator.selectOption).toHaveBeenCalledWith({ label: 'Missing' });
  });
});
