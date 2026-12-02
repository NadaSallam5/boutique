const test = require('node:test');
const assert = require('node:assert');
const data = require('../data/currency_conversion.json');

test('currency data contains USD and EUR', () => {
  assert.ok(data.USD !== undefined);
  assert.ok(data.EUR !== undefined);
});

test('EUR is the base currency (rate 1.0)', () => {
  assert.strictEqual(parseFloat(data.EUR), 1.0);
});
