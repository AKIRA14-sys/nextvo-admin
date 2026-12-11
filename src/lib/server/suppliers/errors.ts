/**
 * Supplier-layer errors.
 *
 * These are deliberately distinct from `ImportDiagnosticError`. The import diagnostics
 * describe *why a fetch failed* (DNS, TLS, 403, too large). The supplier errors describe
 * *why a source could not be used at all*, and the two are shown differently:
 *
 *   - a fetch failure is a transient problem the owner retries;
 *   - `SupplierNotConfiguredError` is a permanent setup gap — the international source has
 *     no credentials until the owner adds them — and reporting it as a fetch failure would
 *     send the owner looking for a network problem that does not exist.
 */

export class SupplierNotConfiguredError extends Error {
  readonly source: string;
  constructor(source: string, message: string) {
    super(message);
    this.name = "SupplierNotConfiguredError";
    this.source = source;
  }
}

export class SupplierFetchError extends Error {
  readonly source: string;
  readonly detail?: string;
  constructor(source: string, message: string, detail?: string) {
    super(message);
    this.name = "SupplierFetchError";
    this.source = source;
    this.detail = detail;
  }
}

/** A stable, honest status string for a source, used by the crawler activity log. */
export type SourceStatus = "ok" | "not_configured" | "error";
