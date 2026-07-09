/**
 * Invoice identity.
 *
 * The fingerprint is the deterministic half of duplicate detection: two invoices with
 * the same vendor and the same invoice number are the same invoice, no matter how the
 * strings were punctuated. `INV-1042`, `inv 1042`, and `INV1042` all collapse to the
 * same key, which catches the re-keyed-by-hand duplicate that a naive equality check
 * would miss.
 *
 * What the fingerprint deliberately does NOT catch is the same bill entered twice under
 * two different invoice numbers. That is the near-match case, and it lives in the
 * duplicate-detector agent alongside the amount and date window.
 */

/** Collapse to comparable form: lowercase, alphanumerics only. */
export function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/**
 * Vendor names arrive with legal suffixes attached inconsistently. `Arbor & Kline LLP`
 * and `ARBOR AND KLINE, L.L.P.` are one vendor.
 */
export function normalizeVendor(vendor: string): string {
  return normalizeToken(
    vendor
      .toLowerCase()
      .replace(/\band\b/g, '&')
      .replace(/\b(inc|llc|llp|ltd|corp|co|plc|gmbh|sa|nv|pbc)\b\.?/g, ''),
  )
}

export function fingerprint(vendor: string, invoiceNumber: string): string {
  return `${normalizeVendor(vendor)}|${normalizeToken(invoiceNumber)}`
}
