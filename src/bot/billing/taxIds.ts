import type Stripe from "stripe";
import { countryName } from "../../dashboard/sections/countries";

// Tax-ID helpers shared by the /billing Address dialog and the support
// dashboard's detail changes: every type Stripe takes, its name, an example in
// Stripe's documented format, and the type a number most likely has.

type StripeTaxType = Stripe.CustomerCreateTaxIdParams.Type;

// [type, name without the country, Stripe's example, shape]. The shape is
// matched against the number without punctuation, upper case; without one it is
// read off the example (digits stay digits, letters stay letters). A country's
// types are tried in this order. Examples: docs.stripe.com/billing/customer/tax-ids
const TYPES: ReadonlyArray<readonly [StripeTaxType, string, string, string?]> = [
  ["ad_nrt", "NRT", "A-123456-Z"],
  ["ae_trn", "TRN", "123456789012345"],
  ["al_tin", "TIN", "J12345678N"],
  ["am_tin", "TIN", "02538904"],
  ["ao_tin", "TIN", "5123456789"],
  ["ar_cuit", "CUIT", "12-3456789-01"],
  ["au_abn", "ABN", "12345678912"],
  ["au_arn", "ARN", "123456789123"],
  ["aw_tin", "TIN", "12345678"],
  ["az_tin", "TIN", "0123456789"],
  ["ba_tin", "TIN", "123456789012"],
  ["bb_tin", "TIN", "1123456789012"],
  ["bd_bin", "BIN", "123456789-0123"],
  ["bf_ifu", "IFU", "12345678A"],
  ["bg_uic", "UIC", "123456789"],
  ["bh_vat", "VAT", "123456789012345"],
  ["bj_ifu", "IFU", "1234567890123"],
  ["bo_tin", "TIN", "123456789"],
  ["br_cnpj", "CNPJ", "01.234.456/5432-10", "[0-9A-Z]{12}\\d{2}"],
  ["br_cpf", "CPF", "123.456.789-87"],
  ["bs_tin", "TIN", "123.456.789"],
  ["by_tin", "TIN", "123456789"],
  ["ca_bn", "BN", "123456789"],
  ["ca_gst_hst", "GST/HST", "123456789RT0002", "\\d{9}RT\\d{4}"],
  ["ca_qst", "QST (Québec)", "1234567890TQ1234", "\\d{10}TQ\\d{4}"],
  ["ca_pst_bc", "PST (British Columbia)", "PST-1234-5678", "PST\\d{8}"],
  ["ca_pst_mb", "PST (Manitoba)", "123456-7"],
  ["ca_pst_sk", "PST (Saskatchewan)", "1234567"],
  ["cd_nif", "NIF", "A0123456M"],
  ["ch_vat", "VAT", "CHE-123.456.789 MWST", "CHE\\d{9}(MWST|TVA|IVA)?"],
  ["ch_uid", "UID", "CHE-123.456.789 HR", "CHE\\d{9}HR"],
  ["cl_tin", "TIN", "12.345.678-K", "\\d{7,8}[0-9K]"],
  ["cm_niu", "NIU", "M123456789000L"],
  ["cn_tin", "TIN", "123456789012345678", "[0-9A-Z]{15,20}"],
  ["co_nit", "NIT", "123.456.789-0", "\\d{9,10}"],
  ["cr_tin", "TIN", "1-234-567890", "\\d{9,12}"],
  ["cv_nif", "NIF", "213456789"],
  ["de_stn", "tax number (Steuernummer)", "1234567890", "\\d{10,11}|\\d{13}"],
  ["do_rcn", "RCN", "123-4567890-1", "\\d{9}|\\d{11}"],
  ["ec_ruc", "RUC", "1234567890001"],
  ["eg_tin", "TIN", "123456789"],
  ["es_cif", "NIF/CIF", "A12345678", "[A-Z]\\d{7}[0-9A-Z]|\\d{8}[A-Z]"],
  ["et_tin", "TIN", "1234567890"],
  ["eu_vat", "VAT", "DE123456789"],
  ["eu_oss_vat", "One Stop Shop VAT", "EU123456789", "EU\\d{9}"],
  ["gb_vat", "VAT", "GB123456789", "(GB)?\\d{9}(\\d{3})?"],
  ["ge_vat", "VAT", "123456789"],
  ["gn_nif", "NIF", "123456789"],
  ["hk_br", "BR", "12345678"],
  ["hr_oib", "OIB", "12345678901"],
  ["hu_tin", "tax number (adószám)", "12345678-1-23"],
  ["id_npwp", "NPWP", "012.345.678.9-012.345", "\\d{15,16}"],
  ["il_vat", "VAT", "000012345"],
  ["in_gst", "GST", "12ABCDE3456FGZH", "\\d{2}[A-Z]{5}\\d{4}[A-Z][0-9A-Z]{3}"],
  ["is_vat", "VAT", "123456", "\\d{5,6}"],
  ["jp_cn", "Corporate Number", "1234567891234"],
  ["jp_trn", "Tax Registration Number", "T1234567891234"],
  ["jp_rn", "Foreign Business Number", "12345"],
  ["ke_pin", "PIN", "P000111111A"],
  ["kg_tin", "TIN", "12345678901234"],
  ["kh_tin", "TIN", "1001-123456789"],
  ["kr_brn", "BRN", "123-45-67890"],
  ["kz_bin", "BIN", "123456789012"],
  ["la_tin", "TIN", "123456789-000"],
  ["li_vat", "VAT", "12345"],
  ["li_uid", "UID", "CHE123456789"],
  ["lk_vat", "VAT", "123456789-1234"],
  ["ma_vat", "VAT", "12345678"],
  ["md_vat", "VAT", "1234567"],
  ["me_pib", "PIB", "12345678"],
  ["mk_vat", "VAT", "MK1234567890123"],
  ["mr_nif", "NIF", "12345678"],
  ["mx_rfc", "RFC", "ABC010203AB9", "[A-Z&Ñ]{3,4}\\d{6}[0-9A-Z]{3}"],
  ["my_sst", "SST", "A12-3456-78912345"],
  ["my_itn", "ITN", "C 1234567890", "[A-Z]{1,2}\\d{10,11}"],
  ["my_frp", "FRP", "12345678"],
  ["ng_tin", "TIN", "1234567890123"],
  ["no_vat", "VAT", "123456789MVA", "(NO)?\\d{9}(MVA)?"],
  ["no_voec", "VOEC", "1234567"],
  ["np_pan", "PAN", "123456789"],
  ["nz_gst", "GST", "123456789", "\\d{8,9}"],
  ["om_vat", "VAT", "OM1234567890"],
  ["pe_ruc", "RUC", "12345678901"],
  ["ph_tin", "TIN", "123456789012", "\\d{9}|\\d{12}"],
  ["pl_nip", "NIP", "1234567890"],
  ["ro_tin", "TIN", "1234567890123"],
  ["rs_pib", "PIB", "123456789"],
  ["ru_inn", "INN", "1234567891", "\\d{10}(\\d{2})?"],
  ["ru_kpp", "KPP", "123456789"],
  ["sa_vat", "VAT", "123456789012345"],
  ["sg_gst", "GST", "M12345678X", "M[0-9A-Z]\\d{7}[0-9A-Z]"],
  ["sg_uen", "UEN", "123456789F", "\\d{8,9}[A-Z]|[RST]\\d{2}[A-Z]{2}\\d{4}[A-Z]"],
  ["si_tin", "tax number (davčna številka)", "12345678"],
  ["sn_ninea", "NINEA", "12345672A2"],
  ["sr_fin", "FIN", "1234567890"],
  ["sv_nit", "NIT", "1234-567890-123-4"],
  ["th_vat", "VAT", "1234567891234"],
  ["tj_tin", "TIN", "123456789"],
  ["tr_tin", "TIN", "0123456789"],
  ["tw_vat", "VAT", "12345678"],
  ["tz_vat", "VAT", "12345678A"],
  ["ua_vat", "VAT", "123456789", "\\d{9,10}|\\d{12}"],
  ["ug_tin", "TIN", "1014751879"],
  ["us_ein", "EIN", "12-3456789"],
  ["uy_ruc", "RUC", "123456789012"],
  ["uz_tin", "TIN", "123456789"],
  ["uz_vat", "VAT", "123456789012"],
  ["ve_rif", "RIF", "A-12345678-9"],
  ["vn_tin", "TIN", "1234567890", "\\d{10}(\\d{2,3})?"],
  ["za_vat", "VAT", "4123456789"],
  ["zm_tin", "TIN", "1004751879"],
  ["zw_tin", "TIN", "1234567890"],
];

// How an EU VAT number starts and what follows, per billing country. A number
// given without its prefix gets it from here.
const EU_VAT: Record<string, { prefix: string; body: string }> = {
  AT: { prefix: "AT", body: "U\\d{8}" },
  BE: { prefix: "BE", body: "[01]\\d{9}" },
  BG: { prefix: "BG", body: "\\d{9,10}" },
  CY: { prefix: "CY", body: "\\d{8}[A-Z]" },
  CZ: { prefix: "CZ", body: "\\d{8,10}" },
  DE: { prefix: "DE", body: "\\d{9}" },
  DK: { prefix: "DK", body: "\\d{8}" },
  EE: { prefix: "EE", body: "\\d{9}" },
  ES: { prefix: "ES", body: "[0-9A-Z]\\d{7}[0-9A-Z]" },
  FI: { prefix: "FI", body: "\\d{8}" },
  FR: { prefix: "FR", body: "[0-9A-Z]{2}\\d{9}" },
  GR: { prefix: "EL", body: "\\d{9}" },
  HR: { prefix: "HR", body: "\\d{11}" },
  HU: { prefix: "HU", body: "\\d{8}" },
  IE: { prefix: "IE", body: "\\d[0-9A-Z]\\d{5}[A-Z]{1,2}" },
  IT: { prefix: "IT", body: "\\d{11}" },
  LT: { prefix: "LT", body: "\\d{9}(\\d{3})?" },
  LU: { prefix: "LU", body: "\\d{8}" },
  LV: { prefix: "LV", body: "\\d{11}" },
  MC: { prefix: "FR", body: "[0-9A-Z]{2}\\d{9}" },
  MT: { prefix: "MT", body: "\\d{8}" },
  NL: { prefix: "NL", body: "\\d{9}B\\d{2}" },
  PL: { prefix: "PL", body: "\\d{10}" },
  PT: { prefix: "PT", body: "\\d{9}" },
  RO: { prefix: "RO", body: "\\d{2,10}" },
  SE: { prefix: "SE", body: "\\d{12}" },
  SI: { prefix: "SI", body: "\\d{8}" },
  SK: { prefix: "SK", body: "\\d{10}" },
};
const EU_VAT_PREFIXED = `(${[...new Set(Object.values(EU_VAT).map((e) => e.prefix)), "XI"].join("|")})[0-9A-Z]{2,13}`;

// Types whose country the plain region name would hide or bloat.
const PLACE: Record<string, string> = { eu: "EU", gb: "UK", us: "US", ae: "UAE" };

function placeOf(type: string): string {
  const cc = type.slice(0, 2);
  return PLACE[cc] ?? countryName(cc);
}

function shapeOf(example: string): string {
  return compactTaxId(example).replace(/[0-9]+|[A-Z]+/g, (run) => `${/\d/.test(run) ? "\\d" : "[A-Z]"}{${run.length}}`);
}

export interface TaxTypeOption {
  value: string;
  label: string; // "Vietnam TIN"
  example: string;
  shape: string; // regex source for the number without punctuation
}

export const TAX_ID_TYPES: TaxTypeOption[] = TYPES.map(([value, name, example, shape]) => ({
  value,
  label: `${placeOf(value)} ${name}`,
  example,
  shape: shape ?? (value === "eu_vat" ? EU_VAT_PREFIXED : shapeOf(example)),
})).sort((a, b) => a.label.localeCompare(b.label, "en"));

const BY_TYPE = new Map(TAX_ID_TYPES.map((t) => [t.value, t]));

export function isListedTaxType(type: string): boolean {
  return BY_TYPE.has(type);
}

export function taxTypeLabel(type: string): string {
  return BY_TYPE.get(type)?.label ?? type.replace(/_/g, " ").toUpperCase();
}

// What the picker needs to know, in the page once: the types, each country's
// own types in the order they are tried, and the bare EU VAT shapes.
export interface TaxTypeData {
  types: TaxTypeOption[];
  byCountry: Record<string, string[]>;
  euBody: Record<string, string>;
}

export const TAX_TYPE_DATA: TaxTypeData = (() => {
  const byCountry: Record<string, string[]> = {};
  for (const [type] of TYPES) {
    if (type.startsWith("eu_")) continue;
    (byCountry[type.slice(0, 2).toUpperCase()] ??= []).push(type);
  }
  byCountry.IM = ["gb_vat"];
  const euBody = Object.fromEntries(Object.entries(EU_VAT).map(([cc, e]) => [cc, e.body]));
  return { types: TAX_ID_TYPES, byCountry, euBody };
})();

// The type a number has, from its own prefix and the billing country; null when
// neither says. The browser runs this same function (html/clientTaxId embeds
// its source), so it uses nothing but its arguments.
//
// A bare number in an EU country is its national tax number when the shape
// fits one: calling it an EU VAT number would turn on reverse charge.
export function pickTaxType(value: string, country: string, data: TaxTypeData): string | null {
  const v = value.toUpperCase().replace(/[^0-9A-Z&Ñ]/g, "");
  const fits = (shape: string) => new RegExp("^(" + shape + ")$").test(v);
  const shapeOfType = (type: string) => {
    const t = data.types.find((x) => x.value === type);
    return t ? t.shape : "";
  };
  if (!v) return null;
  const own = (data.byCountry[country] || []).find((type) => fits(shapeOfType(type)));
  if (own) return own;
  if (data.euBody[country] && fits(data.euBody[country])) return "eu_vat";
  if (/^CHE[0-9]/.test(v)) return "ch_vat";
  if (/^NO[0-9]{9}(MVA)?$/.test(v)) return "no_vat";
  if (/^GB[0-9]/.test(v)) return "gb_vat";
  return fits(shapeOfType("eu_vat")) ? "eu_vat" : null;
}

export function detectTaxIdType(value: string, country = ""): string | null {
  return pickTaxType(value, country, TAX_TYPE_DATA);
}

// The number without punctuation, upper case: how two spellings are compared.
export function compactTaxId(value: string): string {
  return value.toUpperCase().replace(/[^0-9A-Z&Ñ]/g, "");
}

// The number as Stripe documents it for the type: VAT-style numbers without
// spaces and dots, the ones Stripe writes with punctuation (12-3456789) with
// it, an EU or UK VAT number with its prefix. What does not fit the example
// goes to Stripe as typed: Stripe checks every format itself.
export function normalizeTaxIdValue(type: string, raw: string, country = ""): string {
  const typed = raw.trim().toUpperCase();
  const v = compactTaxId(raw);
  if (type === "eu_vat") {
    const eu = EU_VAT[country];
    const prefixed = new RegExp(`^${EU_VAT_PREFIXED}$`).test(v);
    if (eu && !prefixed && new RegExp(`^(${eu.body})$`).test(v)) return eu.prefix + v;
    return typed.replace(/[\s.\-]/g, "");
  }
  if (type === "gb_vat" && /^\d{9}(\d{3})?$/.test(v)) return `GB${v}`;
  if (type === "no_vat" && /^NO\d{9}(MVA)?$/.test(v)) return v.slice(2);
  const che = type === "ch_vat" || type === "ch_uid" ? /^CHE(\d{3})(\d{3})(\d{3})([A-Z]*)$/.exec(v) : null;
  if (che) return `CHE-${che[1]}.${che[2]}.${che[3]}${che[4] ? ` ${che[4]}` : ""}`;
  const known = BY_TYPE.get(type);
  if (known && new RegExp(`^(${known.shape})$`).test(v)) {
    if (v.length !== compactTaxId(known.example).length) return /[^0-9A-Z]/.test(known.example) ? typed : v;
    let i = 0;
    return known.example.replace(/[0-9A-Z]/g, () => v[i++]);
  }
  return /_(vat|gst|hst)$/.test(type) ? typed.replace(/[\s.]/g, "") : typed;
}

export function sameTaxId(a: { type: string; value: string }, b: { type: string; value: string }): boolean {
  return taxIdKey(a.type, a.value) === taxIdKey(b.type, b.value);
}

export function taxIdKey(type: string, value: string): string {
  return `${type}:${compactTaxId(normalizeTaxIdValue(type, value))}`;
}

// One line of the dialog, checked. An empty type is worked out from the number
// and the country; a type outside the list only passes when the customer
// already has it (Stripe adds types before this list does).
export function parseTaxIdRow(
  row: { type: string; value: string },
  country: string,
  existingTypes: ReadonlySet<string>
): { ok: true; type: string; value: string } | { ok: false; error: string } {
  const raw = row.value.trim();
  const shown = raw.slice(0, 30);
  const type = row.type || detectTaxIdType(raw, country);
  if (!type) return { ok: false, error: `Pick a type for ${shown}.` };
  if (!isListedTaxType(type) && !existingTypes.has(type)) return { ok: false, error: `Pick a tax ID type for ${shown}.` };
  const value = normalizeTaxIdValue(type, raw, country);
  if (!/^[A-Z0-9&Ñ .\-/]{2,30}$/.test(value)) {
    return { ok: false, error: `${shown}: 2-30 letters, digits, spaces, dots, dashes or slashes.` };
  }
  return { ok: true, type, value };
}

// A VAT number in Stripe's sense: eu_vat, gb_vat, ch_vat, no_vat and the other
// *_vat types.
export function isVatType(type: string): boolean {
  return /_vat$/.test(type);
}
