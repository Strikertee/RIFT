import { randomHex, isoNow } from './crypto';
import { createAuthBundle, newOac, verifyAuthorisation } from './qr';
import type {
  AllocationRecord,
  AuthBundle,
  Identity,
  Invoice,
  OacToken,
  Receipt,
  RelayResult,
  SyncStatus,
} from '../types';
import { LS, loadLS, saveLS } from './storage';

export interface DemoIssuer {
  publicKeyHex: string;
  privateKeyHex: string;
  keyVersion: string;
}

// Shared demo issuer. A fixed key means an OAC issued on the customer's phone
// verifies on the merchant's TV/device even when both are offline.
const DEMO_ISSUER: DemoIssuer = {
  publicKeyHex: 'f4cabd9e5ba31929d0e1391b9cf8922050b9efb2c662feb51764ecb17f9f72de',
  privateKeyHex: 'e24aaf81fe25889438a10aa16522d844c2a986273002c1e1505c0c2eed07ba03',
  keyVersion: 'v1',
};

const DEMO_CUSTOMER = {
  id: 'usr_rift-demo-customer',
  publicKeyHex: '1b8ad8a005074566da71efd5071b452cd59f84d7ae68f23bd173e2074093e9a6',
  privateKeyHex: 'ce10cd6cf1d090dd0b10f9e78ee090914f55a3c9f9158f541500b59a2127c272',
};

interface DemoLedger {
  spent: Record<string, number>;
  seqs: Record<string, number[]>;
  txids: string[];
  nonces: string[];
}

const EMPTY_LEDGER: DemoLedger = { spent: {}, seqs: {}, txids: [], nonces: [] };

export function getDemoIssuer(): DemoIssuer {
  return DEMO_ISSUER;
}

/** Previous per-device demo issuer, kept only so existing local OACs still verify. */
export function getStoredDemoIssuer(): DemoIssuer | null {
  const existing = loadLS<DemoIssuer | null>(LS.demoIssuer, null);
  return existing?.publicKeyHex && existing?.privateKeyHex ? existing : null;
}

export function getDemoLedger(): DemoLedger {
  return loadLS<DemoLedger>(LS.demoCore, EMPTY_LEDGER);
}

function saveDemoLedger(ledger: DemoLedger) {
  saveLS(LS.demoCore, ledger);
}

export function demoIssueOac(
  customer: Identity,
  amountKobo: number,
  availableKobo: number,
  capRemainingKobo: number,
): OacToken {
  if (amountKobo <= 0) throw new Error('Enter an amount to lock.');
  if (amountKobo > availableKobo) throw new Error('Amount exceeds your available online balance.');
  if (amountKobo > capRemainingKobo) throw new Error('Amount exceeds your remaining offline allocation limit.');
  const issuer = getDemoIssuer();
  const oacId = `oac_${randomHex(24)}`;
  return newOac({
    oacId,
    customerId: customer.id,
    customerPubkeyHex: customer.publicKeyHex,
    amountKobo,
    issuerPrivateKeyHex: issuer.privateKeyHex,
    keyVersion: issuer.keyVersion,
  });
}

/** Build a valid demo customer authorisation for an invoice on the merchant side. */
export function demoAuthForInvoice(invoice: Invoice, amountKobo: number): AuthBundle {
  const oac = newOac({
    oacId: `oac_${randomHex(24)}`,
    customerId: DEMO_CUSTOMER.id,
    customerPubkeyHex: DEMO_CUSTOMER.publicKeyHex,
    amountKobo,
    issuerPrivateKeyHex: DEMO_ISSUER.privateKeyHex,
    keyVersion: DEMO_ISSUER.keyVersion,
  });
  const allocation: AllocationRecord = {
    oac,
    spent_amount_kobo: 0,
    seq_no_counter: 0,
    status: 'ACTIVE',
    created_at: isoNow(),
    mode: 'demo',
  };
  return createAuthBundle(
    allocation,
    invoice,
    amountKobo,
    DEMO_CUSTOMER.id,
    DEMO_CUSTOMER.privateKeyHex,
  );
}

export function demoRelay(
  receipts: Receipt[],
  issuerPublicKeys: string | string[],
): RelayResult[] {
  const ledger = getDemoLedger();
  const sorted = [...receipts].sort((a, b) => a.seq_no - b.seq_no);
  const keys = Array.isArray(issuerPublicKeys) ? issuerPublicKeys : [issuerPublicKeys];
  const results: RelayResult[] = [];

  for (const receipt of sorted) {
    const base = {
      transaction_id: receipt.transaction_id,
      settled_at: undefined as string | undefined,
      simulated_clearing_reference: undefined as string | undefined,
      rejection_reason: undefined as string | undefined,
    };

    if (ledger.txids.includes(receipt.transaction_id)) {
      results.push({ ...base, status: 'IDEMPOTENT_REPLAY', validation_result: 'IDEMPOTENT_REPLAY' });
      continue;
    }

    const bundle = {
      v: 1 as const,
      tx: {
        amount_kobo: receipt.amount_kobo,
        currency: receipt.currency,
        customer_timestamp: receipt.customer_timestamp,
        invoice_nonce: receipt.invoice_nonce,
        merchant_id: receipt.merchant_id,
        oac_id: receipt.oac_id,
        seq_no: receipt.seq_no,
      },
      customer_pubkey_hex: receipt.customer_pubkey_hex,
      customer_signature_hex: receipt.customer_signature_hex,
      transaction_id: receipt.transaction_id,
      oac_token: receipt.oac_token,
    };

    let verification: { ok: true; transactionId: string } | { ok: false; reason: string } = {
      ok: false,
      reason: 'ISSUER_KEY_UNAVAILABLE',
    };
    for (const key of keys) {
      const result = verifyAuthorisation({ bundle, issuerPublicKeyHex: key });
      if (result.ok) {
        verification = result;
        break;
      }
      verification = result;
    }
    if (!verification.ok) {
      const status: SyncStatus =
        verification.reason === 'OAC_EXPIRED' ? 'REJECTED_OVERSPEND' : 'REJECTED_INVALID_SIG';
      results.push({
        ...base,
        status,
        validation_result: 'INVALID_SIGNATURE',
        rejection_reason: verification.reason,
      });
      continue;
    }

    if ((ledger.seqs[receipt.oac_id] ?? []).includes(receipt.seq_no)) {
      results.push({ ...base, status: 'QUARANTINED_COLLISION', validation_result: 'DUPLICATE_SEQUENCE', rejection_reason: 'OAC_SEQUENCE_CONFLICT' });
      continue;
    }
    if (ledger.nonces.includes(receipt.invoice_nonce)) {
      results.push({ ...base, status: 'REJECTED_DUPLICATE', validation_result: 'DUPLICATE', rejection_reason: 'DUPLICATE_INVOICE_NONCE' });
      continue;
    }
    const spent = ledger.spent[receipt.oac_id] ?? 0;
    if (spent + receipt.amount_kobo > receipt.oac_token.allocated_amount_kobo) {
      results.push({ ...base, status: 'REJECTED_OVERSPEND', validation_result: 'OVERSPEND', rejection_reason: 'OAC_BALANCE_EXHAUSTED' });
      continue;
    }

    const settledAt = isoNow();
    const clearingRef = `SIM-${Date.now().toString(36).toUpperCase()}${randomHex(4).toUpperCase()}`;
    ledger.spent[receipt.oac_id] = spent + receipt.amount_kobo;
    ledger.seqs[receipt.oac_id] = [...(ledger.seqs[receipt.oac_id] ?? []), receipt.seq_no];
    ledger.txids.push(receipt.transaction_id);
    ledger.nonces.push(receipt.invoice_nonce);

    results.push({
      transaction_id: receipt.transaction_id,
      status: 'SETTLED (SIMULATED)',
      validation_result: 'VALID',
      simulated_clearing_reference: clearingRef,
      settled_at: settledAt,
    });
  }

  saveDemoLedger(ledger);
  return results;
}

export function demoSpentFor(oacId: string): number {
  return getDemoLedger().spent[oacId] ?? 0;
}
