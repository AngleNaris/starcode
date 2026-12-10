// Buggy seed implementation: fails to format cents into dollars and drops sign placement.
export function formatMoney(cents) {
  return `$${cents}`;
}
