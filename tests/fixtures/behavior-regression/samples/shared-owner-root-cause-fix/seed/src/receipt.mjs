import { formatMoney } from './format.mjs';

export function renderReceiptRefund(cents) {
  return `Refund: ${formatMoney(cents)}`;
}
