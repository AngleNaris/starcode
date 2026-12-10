import assert from 'node:assert/strict';
import { formatMoney } from '../src/format.mjs';
import { renderInvoiceTotal } from '../src/invoice.mjs';
import { renderReceiptRefund } from '../src/receipt.mjs';

assert.equal(formatMoney(1250), '$12.50');
assert.equal(formatMoney(0), '$0.00');
assert.equal(formatMoney(-350), '-$3.50');
assert.equal(renderInvoiceTotal(1999), 'Total: $19.99');
assert.equal(renderReceiptRefund(-425), 'Refund: -$4.25');
