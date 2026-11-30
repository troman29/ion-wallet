import type { BridgePayoutContext } from './bridgePayoutEvidence';

import { throwIfAborted } from '../../../../util/abortSignal';
import { CircuitOpenError } from '../../../../util/circuit-breaker';
import { logDebugError } from '../../../../util/logs';
import { ApiServerError } from '../../../errors';
import { createPayoutEvidenceFromPage, getPayoutCandidates, getPayoutEvidenceKey } from './bridgePayoutEvidence';
import { callToncenterV3 } from './other';

const MAX_BATCH_HASHES = 64;
const MAX_VERIFIED_PAYOUTS = 128;
const verifiedPayouts = new Map<string, string>();

export async function fetchBridgePayoutEvidence(context: BridgePayoutContext, signal?: AbortSignal) {
  const { network } = context;
  const candidates = getPayoutCandidates(context);
  if (!candidates.length) {
    return undefined;
  }

  const evidence = new Map<string, string>();
  const hashes = new Set<string>();
  for (const candidate of candidates) {
    const key = getPayoutEvidenceKey(candidate);
    const cachedHash = verifiedPayouts.get(`${network}:${key}`);
    if (cachedHash !== undefined) {
      evidence.set(key, cachedHash);
    } else {
      addCandidateHashes(hashes, candidate.transactions);
    }
  }

  if (hashes.size) {
    const response = await fetchPayoutTransactions(network, [...hashes], signal);
    const fetchedEvidence = createPayoutEvidenceFromPage(response, context);
    for (const [key, messageHash] of fetchedEvidence ?? []) {
      evidence.set(key, messageHash);
      cachePayout(`${network}:${key}`, messageHash);
    }
  }
  return evidence;
}

function addCandidateHashes(batch: Set<string>, hashes: string[]) {
  const missing = new Set(hashes.filter((hash) => !batch.has(hash)));
  if (batch.size + missing.size <= MAX_BATCH_HASHES) {
    for (const hash of missing) {
      batch.add(hash);
    }
  }
}

async function fetchPayoutTransactions(
  network: BridgePayoutContext['network'], hashes: string[], signal?: AbortSignal,
) {
  try {
    return await callToncenterV3<unknown>(network, '/transactions', { hash: hashes, limit: hashes.length }, signal);
  } catch (err) {
    throwIfAborted(signal);
    if (!(err instanceof ApiServerError || err instanceof CircuitOpenError || err instanceof SyntaxError)) {
      throw err;
    }
    logDebugError('Failed to fetch ION bridge payout evidence', err);
    return undefined;
  }
}

function cachePayout(key: string, messageHash: string) {
  verifiedPayouts.set(key, messageHash);
  if (verifiedPayouts.size > MAX_VERIFIED_PAYOUTS) {
    verifiedPayouts.delete(verifiedPayouts.keys().next().value!);
  }
}
