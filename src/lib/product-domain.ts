export type PublicationStatus = "draft" | "published" | "unpublished" | "unavailable";
export type ProductSaveAction = "draft" | "published" | "current";

const publicationStatuses: PublicationStatus[] = ["draft", "published", "unpublished", "unavailable"];

export function resolveProductStatus(
  action: ProductSaveAction,
  currentStatus: string,
  isNew: boolean,
): PublicationStatus {
  if (action === "draft") return "draft";
  if (action === "published") return "published";
  if (publicationStatuses.includes(currentStatus as PublicationStatus)) {
    return currentStatus as PublicationStatus;
  }
  return isNew ? "draft" : "unpublished";
}

export function validateSupplierCost(priceInput: string, currencyInput: string) {
  const price = priceInput.trim();
  const currency = currencyInput.trim().toUpperCase();
  if (!price) return { supplierPrice: null as number | null, supplierCurrency: "" };
  const amount = Number(price);
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error("Enter a valid non-negative supplier cost.");
  }
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new Error("Enter the supplier cost currency as a three-letter code (for example USD, GBP, EUR or NGN).");
  }
  return { supplierPrice: amount, supplierCurrency: currency };
}
