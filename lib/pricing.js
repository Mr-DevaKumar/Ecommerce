export const FREE_SHIPPING_ABOVE = 999;
export const SHIPPING_FEE = 49;

export function computeTotals(subtotal) {
  const shipping = subtotal === 0 || subtotal >= FREE_SHIPPING_ABOVE ? 0 : SHIPPING_FEE;
  return { subtotal, shipping, total: subtotal + shipping };
}