export function checkoutPhone(input: string) {
  return input
    .trim()
    .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 1776))
    .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 1632))
    .replace(/[\s-]/g, "")
    .replace(/^(?:\+98|0098|98)(?=9\d{9}$)/, "0");
}
