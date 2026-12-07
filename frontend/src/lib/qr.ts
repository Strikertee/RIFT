import { base64UrlDecode, base64UrlEncode, bytesToHex, deriveTransactionId, hexToBytes, isoNow, randomHex, signCanonical, verifyCanonical } from './crypto';
import type { AllocationRecord, AuthBundle, Invoice, OacToken, TxPayload } from '../types';

export const AUTH_PREFIX = 'R1.';
const AUTH_COMPACT_PREFIX = 'R2.';
const AUTH_COMPACT_BYTES = 237;
const OAC_ID_BYTES_OFFSET = 32;
const OAC_ID_BYTES_MAX = 16;
const MAX_COMPACT_KOBO = 0xff_ff_ff;
export const INVOICE_PREFIX = 'I1|';
export const OAC_DURATION_HOURS = 24;

export function makeInvoice(merchantId: string, amountKobo: number): Invoice {
  return {
    t: 'INV',
    m: merchantId,
    a: amountKobo,
    c: 'NGN',
    n: `inv_${randomHex(10)}`,
    ts: Math.floor(Date.now() / 1000),
  };
}

export function encodeInvoice(invoice: Invoice): string {
  // Keep the merchant QR payload compact: the customer camera has less work
  // to do and the modules stay large enough for a phone screen.
  return `${INVOICE_PREFIX}${invoice.m}|${invoice.a}|${invoice.n}|${invoice.ts}`;
}

export function decodeInvoice(token: string): Invoice {
  const trimmed = token.trim();
  if (trimmed.startsWith(INVOICE_PREFIX)) {
    const [m, amount, n, timestamp, ...rest] = trimmed.slice(INVOICE_PREFIX.length).split('|');
    const a = Number(amount);
    const ts = Number(timestamp);
    if (
      rest.length > 0 ||
      !m ||
      !n ||
      !Number.isSafeInteger(a) ||
      a <= 0 ||
      !Number.isSafeInteger(ts) ||
      ts <= 0
    ) {
      throw new Error('Malformed invoice');
    }
    return { t: 'INV', m, a, c: 'NGN', n, ts };
  }

  // Backwards compatibility for invoices generated before the compact format.
  const parsed = JSON.parse(trimmed) as Partial<Invoice>;
  if (parsed.t !== 'INV') throw new Error('Not an invoice token');
  if (!parsed.m || typeof parsed.a !== 'number' || !parsed.n) throw new Error('Malformed invoice');
  return {
    t: 'INV',
    m: parsed.m,
    a: parsed.a,
    c: 'NGN',
    n: parsed.n,
    ts: typeof parsed.ts === 'number' ? parsed.ts : 0,
  };
}

export function isInvoiceToken(token: string): boolean {
  try {
    decodeInvoice(token);
    return true;
  } catch {
    return false;
  }
}

export function oacPayload(oac: Omit<OacToken, 'issuer_signature_hex'>) {
  return {
    allocated_amount_kobo: oac.allocated_amount_kobo,
    currency: oac.currency,
    customer_id: oac.customer_id,
    customer_pubkey_hex: oac.customer_pubkey_hex,
    expires_at: oac.expires_at,
    issued_at: oac.issued_at,
    issuer_key_version: oac.issuer_key_version,
    oac_id: oac.oac_id,
  };
}

export function txPayload(input: Omit<TxPayload, 'currency'> & { currency?: 'NGN' }): TxPayload {
  return {
    amount_kobo: input.amount_kobo,
    currency: input.currency ?? 'NGN',
    customer_timestamp: input.customer_timestamp,
    invoice_nonce: input.invoice_nonce,
    merchant_id: input.merchant_id,
    oac_id: input.oac_id,
    seq_no: input.seq_no,
  };
}

export function createAuthBundle(
  allocation: AllocationRecord,
  invoice: Invoice,
  amountKobo: number,
  customerId: string,
  customerPrivateKeyHex: string,
): AuthBundle {
  const seqNo = allocation.seq_no_counter + 1;
  const tx = txPayload({
    amount_kobo: amountKobo,
    customer_timestamp: Math.floor(Date.now() / 1000),
    invoice_nonce: invoice.n,
    merchant_id: invoice.m,
    oac_id: allocation.oac.oac_id,
    seq_no: seqNo,
  });
  const signature = signCanonical(tx, customerPrivateKeyHex);
  return {
    v: 1,
    tx,
    customer_pubkey_hex: allocation.oac.customer_pubkey_hex,
    customer_signature_hex: signature,
    transaction_id: deriveTransactionId(allocation.oac.oac_id, seqNo, invoice.n),
    oac_token: allocation.oac,
  };
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(text: string): Uint8Array {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function readUint24(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 16) | (bytes[offset + 1] << 8) | bytes[offset + 2];
}

function writeUint24(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 16) & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = value & 0xff;
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  );
}

function writeUint32(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function formatPrefixedUuid(bytes: Uint8Array, prefix: string): string {
  const hex = bytesToHex(bytes);
  return `${prefix}${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function parsePrefixedUuid(value: string, prefix: string): Uint8Array | null {
  if (!value.startsWith(prefix)) return null;
  const raw = value.slice(prefix.length).replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/.test(raw)) return null;
  const bytes = hexToBytes(raw);
  return formatPrefixedUuid(bytes, prefix) === value ? bytes : null;
}

function parseHexSuffixId(value: string, prefix: string): { bytes: Uint8Array; length: number } | null {
  if (!value.startsWith(prefix)) return null;
  const raw = value.slice(prefix.length);
  if (raw.length === 0 || raw.length > OAC_ID_BYTES_MAX * 2 || raw.length % 2 !== 0) return null;
  if (!/^[0-9a-f]+$/.test(raw)) return null;
  return { bytes: hexToBytes(raw), length: raw.length / 2 };
}

function isoTimestampToSeconds(value: string): number | null {
  const millis = Date.parse(value);
  if (!Number.isFinite(millis) || millis % 1000 !== 0) return null;
  const normalized = new Date(millis).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return normalized === value ? millis / 1000 : null;
}

function secondsToIsoTimestamp(value: number): string {
  return new Date(value * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// R2 payload layout (237 bytes): amount 3, customer timestamp 4, seq 4,
// invoice nonce 5, merchant UUID 16, OAC id length 1, OAC id 16 (padded),
// customer pubkey 32, customer signature 64, customer UUID 16,
// allocated amount 3, issued_at 4, expires_at 4, key version 1, issuer signature 64.
function encodeCompactAuth(bundle: AuthBundle): string | null {
  const { tx, oac_token: oac } = bundle;
  if (bundle.v !== 1 || tx.currency !== 'NGN' || oac.currency !== 'NGN') return null;
  if (oac.oac_id !== tx.oac_id || oac.customer_pubkey_hex !== bundle.customer_pubkey_hex) return null;
  if (oac.issuer_key_version !== 'v1') return null;
  if (!Number.isSafeInteger(tx.amount_kobo) || tx.amount_kobo <= 0 || tx.amount_kobo > MAX_COMPACT_KOBO) return null;
  if (!Number.isSafeInteger(oac.allocated_amount_kobo) || oac.allocated_amount_kobo <= 0 || oac.allocated_amount_kobo > MAX_COMPACT_KOBO) return null;
  if (!Number.isSafeInteger(tx.seq_no) || tx.seq_no <= 0 || tx.seq_no > 0xffff_ffff) return null;
  if (!Number.isSafeInteger(tx.customer_timestamp) || tx.customer_timestamp <= 0 || tx.customer_timestamp > 0xffff_ffff) return null;
  if (!/^inv_[0-9a-f]{10}$/.test(tx.invoice_nonce)) return null;
  if (!/^[0-9a-f]{64}$/.test(bundle.customer_pubkey_hex)) return null;
  if (!/^[0-9a-f]{128}$/.test(bundle.customer_signature_hex)) return null;
  if (!/^[0-9a-f]{128}$/.test(oac.issuer_signature_hex)) return null;
  if (bundle.transaction_id !== deriveTransactionId(tx.oac_id, tx.seq_no, tx.invoice_nonce)) return null;

  const merchantBytes = parsePrefixedUuid(tx.merchant_id, 'mch_');
  const oacId = parseHexSuffixId(tx.oac_id, 'oac_');
  const customerBytes = parsePrefixedUuid(oac.customer_id, 'usr_');
  const issuedAt = isoTimestampToSeconds(oac.issued_at);
  const expiresAt = isoTimestampToSeconds(oac.expires_at);
  if (!merchantBytes || !oacId || !customerBytes || issuedAt === null || expiresAt === null) return null;
  if (expiresAt <= issuedAt || expiresAt > 0xffff_ffff) return null;

  const bytes = new Uint8Array(AUTH_COMPACT_BYTES);
  writeUint24(bytes, 0, tx.amount_kobo);
  writeUint32(bytes, 3, tx.customer_timestamp);
  writeUint32(bytes, 7, tx.seq_no);
  bytes.set(hexToBytes(tx.invoice_nonce.slice(4)), 11);
  bytes.set(merchantBytes, 16);
  bytes[OAC_ID_BYTES_OFFSET] = oacId.length;
  bytes.set(oacId.bytes, OAC_ID_BYTES_OFFSET + 1);
  bytes.set(hexToBytes(bundle.customer_pubkey_hex), 49);
  bytes.set(hexToBytes(bundle.customer_signature_hex), 81);
  bytes.set(customerBytes, 145);
  writeUint24(bytes, 161, oac.allocated_amount_kobo);
  writeUint32(bytes, 164, issuedAt);
  writeUint32(bytes, 168, expiresAt);
  bytes[172] = 1;
  bytes.set(hexToBytes(oac.issuer_signature_hex), 173);
  return AUTH_COMPACT_PREFIX + bytesToBase64Url(bytes);
}

function decodeCompactAuth(token: string): AuthBundle {
  const bytes = base64UrlToBytes(token.slice(AUTH_COMPACT_PREFIX.length));
  if (bytes.length !== AUTH_COMPACT_BYTES || bytes[172] !== 1) throw new Error('MALFORMED_TOKEN');
  const oacIdLength = bytes[OAC_ID_BYTES_OFFSET];
  if (oacIdLength <= 0 || oacIdLength > OAC_ID_BYTES_MAX) throw new Error('MALFORMED_TOKEN');
  const amountKobo = readUint24(bytes, 0);
  const customerTimestamp = readUint32(bytes, 3);
  const seqNo = readUint32(bytes, 7);
  const invoiceNonce = `inv_${bytesToHex(bytes.subarray(11, 16))}`;
  const merchantId = formatPrefixedUuid(bytes.subarray(16, 32), 'mch_');
  const oacId = `oac_${bytesToHex(bytes.subarray(OAC_ID_BYTES_OFFSET + 1, OAC_ID_BYTES_OFFSET + 1 + oacIdLength))}`;
  const customerPubkeyHex = bytesToHex(bytes.subarray(49, 81));
  const customerSignatureHex = bytesToHex(bytes.subarray(81, 145));
  const customerId = formatPrefixedUuid(bytes.subarray(145, 161), 'usr_');
  const allocatedAmountKobo = readUint24(bytes, 161);
  const issuedAt = readUint32(bytes, 164);
  const expiresAt = readUint32(bytes, 168);
  const issuerSignatureHex = bytesToHex(bytes.subarray(173, 237));
  if (amountKobo <= 0 || allocatedAmountKobo <= 0 || expiresAt <= issuedAt) throw new Error('MALFORMED_TOKEN');

  const tx: TxPayload = {
    amount_kobo: amountKobo,
    currency: 'NGN',
    customer_timestamp: customerTimestamp,
    invoice_nonce: invoiceNonce,
    merchant_id: merchantId,
    oac_id: oacId,
    seq_no: seqNo,
  };
  return {
    v: 1,
    tx,
    customer_pubkey_hex: customerPubkeyHex,
    customer_signature_hex: customerSignatureHex,
    transaction_id: deriveTransactionId(oacId, seqNo, invoiceNonce),
    oac_token: {
      oac_id: oacId,
      customer_id: customerId,
      customer_pubkey_hex: customerPubkeyHex,
      allocated_amount_kobo: allocatedAmountKobo,
      currency: 'NGN',
      issued_at: secondsToIsoTimestamp(issuedAt),
      expires_at: secondsToIsoTimestamp(expiresAt),
      issuer_key_version: 'v1',
      issuer_signature_hex: issuerSignatureHex,
    },
  };
}

export function encodeAuth(bundle: AuthBundle): string {
  // Pack the signed fields into a fixed 237-byte token. The old JSON bundle
  // produced a version-40 QR; this keeps the customer QR at version 11.
  return encodeCompactAuth(bundle) ?? AUTH_PREFIX + base64UrlEncode(JSON.stringify(bundle));
}

export function decodeAuth(token: string): AuthBundle {
  const trimmed = token.trim();
  if (trimmed.startsWith(AUTH_COMPACT_PREFIX)) return decodeCompactAuth(trimmed);
  let json: string;
  if (trimmed.startsWith(AUTH_PREFIX)) json = base64UrlDecode(trimmed.slice(AUTH_PREFIX.length));
  else if (trimmed.startsWith('{')) json = trimmed;
  else throw new Error('MALFORMED_TOKEN');
  const bundle = JSON.parse(json) as AuthBundle;
  if (!bundle?.tx || !bundle?.oac_token || !bundle.customer_signature_hex) {
    throw new Error('MALFORMED_TOKEN');
  }
  return bundle;
}

export function isAuthToken(token: string): boolean {
  const trimmed = token.trim();
  return trimmed.startsWith(AUTH_COMPACT_PREFIX) || trimmed.startsWith(AUTH_PREFIX) || (trimmed.startsWith('{') && trimmed.includes('oac_token'));
}

export interface VerificationInput {
  bundle: AuthBundle;
  expectedMerchantId?: string;
  expectedAmountKobo?: number;
  expectedNonce?: string;
  issuerPublicKeyHex: string;
  invoiceConsumed?: boolean;
  lastSeqNo?: number;
}

export type VerificationResult =
  | { ok: true; transactionId: string }
  | { ok: false; reason: string };

export function verifyAuthorisation(input: VerificationInput): VerificationResult {
  const { bundle, issuerPublicKeyHex } = input;
  const oac = bundle.oac_token;
  const tx = bundle.tx;

  if (!oac?.oac_id || !oac.customer_pubkey_hex || !bundle.customer_signature_hex) {
    return { ok: false, reason: 'MALFORMED_TOKEN' };
  }
  if (oac.customer_pubkey_hex !== bundle.customer_pubkey_hex) {
    return { ok: false, reason: 'CUSTOMER_PUBKEY_MISMATCH' };
  }
  if (!verifyCanonical(oacPayload(oac), oac.issuer_signature_hex, issuerPublicKeyHex)) {
    return { ok: false, reason: 'INVALID_ISSUER_OAC_SIGNATURE' };
  }
  if (new Date(oac.expires_at).getTime() <= Date.now()) {
    return { ok: false, reason: 'OAC_EXPIRED' };
  }
  if (input.expectedMerchantId && tx.merchant_id !== input.expectedMerchantId) {
    return { ok: false, reason: 'MERCHANT_MISMATCH' };
  }
  if (typeof input.expectedAmountKobo === 'number' && tx.amount_kobo !== input.expectedAmountKobo) {
    return { ok: false, reason: 'AMOUNT_MISMATCH' };
  }
  if (input.expectedNonce && tx.invoice_nonce !== input.expectedNonce) {
    return { ok: false, reason: 'NONCE_MISMATCH' };
  }
  const expectedId = deriveTransactionId(tx.oac_id, tx.seq_no, tx.invoice_nonce);
  if (expectedId !== bundle.transaction_id) {
    return { ok: false, reason: 'TRANSACTION_ID_MISMATCH' };
  }
  if (tx.amount_kobo <= 0 || tx.amount_kobo > oac.allocated_amount_kobo) {
    return { ok: false, reason: 'AMOUNT_EXCEEDS_OAC' };
  }
  if (!Number.isInteger(tx.customer_timestamp) || tx.customer_timestamp <= 0) {
    return { ok: false, reason: 'INVALID_CUSTOMER_TIMESTAMP' };
  }
  if (tx.customer_timestamp > Math.floor(Date.now() / 1000) + 300) {
    return { ok: false, reason: 'INVALID_CUSTOMER_TIMESTAMP' };
  }
  if (input.invoiceConsumed) return { ok: false, reason: 'INVOICE_ALREADY_CONSUMED' };
  if (typeof input.lastSeqNo === 'number' && tx.seq_no <= input.lastSeqNo) {
    return { ok: false, reason: 'SEQ_ROLLBACK' };
  }
  if (!verifyCanonical(tx, bundle.customer_signature_hex, bundle.customer_pubkey_hex)) {
    return { ok: false, reason: 'INVALID_CUSTOMER_SIGNATURE' };
  }
  return { ok: true, transactionId: bundle.transaction_id };
}

export function newOac(input: {
  oacId: string;
  customerId: string;
  customerPubkeyHex: string;
  amountKobo: number;
  issuerPrivateKeyHex: string;
  keyVersion?: string;
  issuedAt?: string;
  expiresAt?: string;
}): OacToken {
  const issuedAt = input.issuedAt ?? isoNow();
  const expiresAt =
    input.expiresAt ?? isoNow(new Date(Date.now() + OAC_DURATION_HOURS * 60 * 60 * 1000));
  const unsigned = {
    oac_id: input.oacId,
    customer_id: input.customerId,
    customer_pubkey_hex: input.customerPubkeyHex,
    allocated_amount_kobo: input.amountKobo,
    currency: 'NGN' as const,
    issued_at: issuedAt,
    expires_at: expiresAt,
    issuer_key_version: input.keyVersion ?? 'v1',
  };
  return {
    ...unsigned,
    issuer_signature_hex: signCanonical(oacPayload(unsigned), input.issuerPrivateKeyHex),
  };
}
