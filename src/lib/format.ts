export function formatMoney(amount: number | string | null | undefined, currency = "NGN") {
  // Number("") and Number("  ") are 0, which used to render a blank price as a
  // real ₦0.00 across products, inventory, dashboard and analytics.
  if (amount === null || amount === undefined) return "—";
  if (typeof amount === "string" && amount.trim() === "") return "—";
  const value = Number(amount);
  if (!Number.isFinite(value)) return "—";
  try {
    return new Intl.NumberFormat("en-NG", { style: "currency", currency, maximumFractionDigits: 2 }).format(value);
  } catch {
    return `${currency} ${value.toLocaleString("en-NG")}`;
  }
}

export function slugify(value: string) {
  return value
    .normalize("NFKD")
    .toLowerCase()
    .trim()
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function safeError(error: unknown) {
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string")
    return error.message.slice(0, 260);
  return "The request could not be completed.";
}

export function titleCase(value: string) {
  return value.replace(/[_-]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}
