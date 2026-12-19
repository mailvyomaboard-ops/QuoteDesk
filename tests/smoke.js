const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('public/app.js', 'utf8');

const context = vm.createContext({});
for (const name of ['calc', 'quoteTotals']) {
  const line = source.split('\n').find(value => value.startsWith(`function ${name}(`));
  assert.ok(line, `Could not find ${name}()`);
  vm.runInContext(line, context);
}
const calc = context.calc;
const quoteTotals = context.quoteTotals;

const quote = {
  items: [{ qty: 2, rate: 100, discount: 10, gst: 18 }],
  extra: 10,
  roundoff: -0.4,
  overallDiscount: 10
};
const totals = quoteTotals(quote);
assert.equal(totals.calc.sub, 200);
assert.equal(totals.calc.disc, 20);
assert.equal(totals.calc.taxable, 180);
assert.equal(totals.overallDiscountAmount, 18);
assert.ok(Math.abs(totals.calc.tax - 29.16) < 1e-9);
assert.ok(Math.abs(totals.total - 200.76) < 1e-9);

const invalid = calc({ items: [{ qty: -2, rate: -100, discount: 150, gst: -5 }] });
assert.equal(invalid.sub, 0, 'negative quantity/rate must not reduce totals');
assert.equal(invalid.disc, 0);
assert.equal(invalid.tax, 0);

const fullyDiscounted = quoteTotals({ items: [{ qty: 1, rate: 100, gst: 18 }], overallDiscount: 100 });
assert.equal(fullyDiscounted.total, 0);
assert.equal(fullyDiscounted.calc.tax, 0);

assert.match(source, /data\.overallDiscountAmount=calcData\.overallDiscountAmount/);
assert.ok(source.includes("!x.companies['green-gallery']"));
console.log('QuoteDesk smoke tests passed.');
