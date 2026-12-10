import { formatMoney } from './format.mjs';

export function renderInvoiceTotal(cents) {
  return `Total: ${formatMoney(cents)}`;
}
