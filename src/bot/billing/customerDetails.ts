import type Stripe from "stripe";
import { countryName, isCountryCode } from "../../dashboard/sections/countries";
import { isVatType, normalizeTaxIdValue, parseTaxIdRow, sameTaxId, taxTypeLabel } from "./taxIds";

// The part of a Stripe customer the support dashboard may ask to change: the
// name, the billing address and one tax ID. A change request stores what the
// teammate saw (`before`) next to what they asked for (`after`); approval
// applies it only while the customer still matches `before`.

export interface CustomerDetails {
  name: string;
  line1: string;
  line2: string;
  postal: string;
  city: string;
  state: string;
  country: string; // ISO alpha-2, "" for none
  // The one tax ID, of any type. Named for the VAT ID it started as: stored
  // requests carry the key.
  vat: { type: string; value: string } | null;
}

export type DetailField = "name" | "address" | "vat";

const ADDRESS_KEYS = ["line1", "line2", "postal", "city", "state", "country"] as const;

// The customer's tax ID as support sees it: the first *_vat one, else the first
// of any type. Further tax IDs are not support's to change and stay untouched.
export function primaryTaxId(taxIds: Stripe.TaxId[]): Stripe.TaxId | null {
  return taxIds.find((t) => isVatType(t.type)) ?? taxIds[0] ?? null;
}

export function detailsOf(customer: Stripe.Customer, taxIds: Stripe.TaxId[]): CustomerDetails {
  const a = customer.address;
  const vat = primaryTaxId(taxIds);
  return {
    name: (customer.name ?? "").trim(),
    line1: (a?.line1 ?? "").trim(),
    line2: (a?.line2 ?? "").trim(),
    postal: (a?.postal_code ?? "").trim(),
    city: (a?.city ?? "").trim(),
    state: (a?.state ?? "").trim(),
    country: (a?.country ?? "").trim().toUpperCase(),
    vat: vat ? { type: vat.type, value: normalizeTaxIdValue(vat.type, vat.value) } : null,
  };
}

export function changedFields(a: CustomerDetails, b: CustomerDetails): DetailField[] {
  const out: DetailField[] = [];
  if (a.name !== b.name) out.push("name");
  if (ADDRESS_KEYS.some((k) => a[k] !== b[k])) out.push("address");
  if (a.vat && b.vat ? !sameTaxId(a.vat, b.vat) : a.vat !== b.vat) out.push("vat");
  return out;
}

export const FIELD_LABEL: Record<DetailField, string> = { name: "Name", address: "Address", vat: "Tax ID" };

export function fieldList(fields: DetailField[]): string {
  return fields.map((f) => FIELD_LABEL[f]).join(", ");
}

// For a sentence: "name, address and tax ID".
export function fieldPhrase(fields: DetailField[]): string {
  const words = fields.map((f) => (f === "vat" ? "tax ID" : FIELD_LABEL[f].toLowerCase()));
  return words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}` : words.join("");
}

// One line: "Torstraße 109, 10119 Berlin, DE".
export function addressText(d: CustomerDetails): string {
  const parts = [d.line1, d.line2, [d.postal, d.city].filter(Boolean).join(" "), d.state, d.country].filter(Boolean);
  return parts.join(", ");
}

// Several lines, the country spelled out, as an invoice prints it.
export function addressLines(d: CustomerDetails): string {
  return [d.line1, d.line2, [d.postal, d.city].filter(Boolean).join(" "), d.state, countryName(d.country)]
    .filter(Boolean)
    .join("\n");
}

export function fieldValue(d: CustomerDetails, f: DetailField): string {
  if (f === "name") return d.name || "None";
  if (f === "address") return addressText(d) || "None";
  return d.vat ? `${d.vat.value} (${taxTypeLabel(d.vat.type)})` : "None";
}

function cleanStr(v: unknown, max: number): string | null {
  if (v == null) return "";
  if (typeof v !== "string" || v.length > max) return null;
  return v.trim();
}

// Read the dialog's fields (or a stored request) into CustomerDetails. Every
// field is prefilled in the dialog, so a blank field means "clear it".
// `vat` is the number and `vatType` its type, worked out when empty. `known` is
// the tax ID already on the customer: unchanged, it stays exactly as it is.
export function parseDetailsInput(
  raw: Record<string, unknown>,
  known: { type: string; value: string } | null
): { ok: true; value: CustomerDetails } | { ok: false; error: string; field?: string } {
  const name = cleanStr(raw.name, 256);
  const line1 = cleanStr(raw.line1, 200);
  const line2 = cleanStr(raw.line2, 200);
  const postal = cleanStr(raw.postal, 40);
  const city = cleanStr(raw.city, 200);
  const state = cleanStr(raw.state, 200);
  const countryRaw = cleanStr(raw.country, 2);
  const vatRaw = cleanStr(raw.vat, 40);
  const vatType = cleanStr(raw.vatType, 20);
  if (name == null || line1 == null || line2 == null || postal == null || city == null || state == null || countryRaw == null || vatRaw == null || vatType == null) {
    return { ok: false, error: "A field is too long." };
  }
  const country = countryRaw.toUpperCase();
  if (country && !isCountryCode(country)) return { ok: false, error: "Pick a country from the list.", field: "country" };
  if ([line1, line2, postal, city, state].some(Boolean) && !country) {
    return { ok: false, error: "Pick a country for the address.", field: "country" };
  }

  let vat: CustomerDetails["vat"] = null;
  if (vatRaw) {
    if (known && sameTaxId(known, { type: vatType || known.type, value: vatRaw })) vat = known;
    else {
      const parsed = parseTaxIdRow({ type: vatType, value: vatRaw }, country, new Set(known ? [known.type] : []));
      if (!parsed.ok) return { ok: false, error: parsed.error, field: "vat" };
      vat = { type: parsed.type, value: parsed.value };
    }
  }
  return { ok: true, value: { name, line1, line2, postal, city, state, country, vat } };
}

// A stored request's details, checked again (the row is data from the DB, the
// shape a hostile client once sent).
export function parseStoredDetails(raw: unknown): CustomerDetails | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const vatObj = o.vat && typeof o.vat === "object" && !Array.isArray(o.vat) ? (o.vat as Record<string, unknown>) : null;
  if (o.vat != null && !vatObj) return null;
  const vat =
    vatObj && typeof vatObj.type === "string" && typeof vatObj.value === "string" && /^[a-z]{2}_[a-z_]{2,17}$/.test(vatObj.type)
      ? { type: vatObj.type.slice(0, 20), value: vatObj.value.slice(0, 40) }
      : null;
  if (vatObj && !vat) return null;
  const parsed = parseDetailsInput({ ...o, vat: vat?.value ?? "", vatType: vat?.type ?? "" }, vat);
  if (!parsed.ok) return null;
  return { ...parsed.value, vat };
}

// The Stripe address param for a details value ("" clears it).
export function stripeAddress(d: CustomerDetails): Stripe.AddressParam | "" {
  const empty = ADDRESS_KEYS.every((k) => !d[k]);
  if (empty) return "";
  return { line1: d.line1, line2: d.line2, postal_code: d.postal, city: d.city, state: d.state, country: d.country };
}
