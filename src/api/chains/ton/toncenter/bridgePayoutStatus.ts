import type { ApiActivity, ApiNetwork, ApiTransactionActivity } from '../../../types';
import type { Transaction, TransactionMessage } from './types';

import { IONCOIN } from '../../../../config';
import { throwIfAborted } from '../../../../util/abortSignal';
import { parseTxId } from '../../../../util/activities';
import { logDebugError } from '../../../../util/logs';
import { BRIDGE_CONFIG } from '../../../bridge/config';
import { areIonAddressesEqual } from '../../../bridge/helpers';
import { readBridgePayoutReference } from '../../../bridge/payout';
import { callToncenterV3 } from './other';

type PayoutEvidenceOptions = {
  network: ApiNetwork;
  activities: ApiActivity[];
  signal?: AbortSignal;
};

type PayoutCandidate = ApiTransactionActivity & {
  extra: { chainTransactionHashes: string[] };
};

type PayoutMessage = TransactionMessage & { source: string; destination: string; value: string };

const MAX_BATCH_HASHES = 64;
const MAX_VERIFIED_PAYOUTS = 128;
const verifiedPayouts = new Set<string>();

export async function resolveBridgePayouts({ network, activities, signal }: PayoutEvidenceOptions) {
  const candidates = activities.filter((activity) => isPayoutCandidate(activity, network));
  const hashes = getBatchHashes(candidates, network);
  if (!candidates.length) {
    return activities;
  }

  const transactions = hashes.length ? await fetchPayoutTransactions({ network, hashes, signal }) : [];
  return applyBridgePayoutEvidence({ network, activities, transactions });
}

export function applyBridgePayoutEvidence({ network, activities, transactions }: {
  network: ApiNetwork;
  activities: ApiActivity[];
  transactions: Transaction[];
}): ApiActivity[] {
  return activities.map((activity) => {
    if (!isPayoutCandidate(activity, network)) {
      return activity;
    }

    const cacheKey = getPayoutKey(activity, network);
    if (verifiedPayouts.has(cacheKey) || hasPayoutEvidence({ activity, network, transactions })) {
      rememberPayout(cacheKey);
      return { ...activity, status: 'completed' };
    }

    return activity;
  });
}

function isPayoutCandidate(activity: ApiActivity, network: ApiNetwork): activity is PayoutCandidate {
  return activity.kind === 'transaction' && activity.status === 'failed' && activity.isIncoming
    && activity.slug === IONCOIN.slug && activity.amount > 0n
    && (activity.extra?.chainTransactionHashes?.length ?? 0) >= 2
    && areIonAddressesEqual(activity.fromAddress, BRIDGE_CONFIG[network].bridge);
}

function getBatchHashes(candidates: PayoutCandidate[], network: ApiNetwork) {
  const hashes = new Set<string>();
  for (const candidate of candidates) {
    if (verifiedPayouts.has(getPayoutKey(candidate, network))) {
      continue;
    }

    const newHashes = new Set(candidate.extra.chainTransactionHashes.filter((hash) => !hashes.has(hash)));
    if (hashes.size + newHashes.size > MAX_BATCH_HASHES) {
      continue;
    }

    for (const hash of newHashes) {
      hashes.add(hash);
    }
  }
  return [...hashes];
}

async function fetchPayoutTransactions({ network, hashes, signal }: {
  network: ApiNetwork;
  hashes: string[];
  signal?: AbortSignal;
}) {
  try {
    const { transactions } = await callToncenterV3<{ transactions: Transaction[] }>(network, '/transactions', {
      hash: hashes,
      limit: hashes.length,
    }, signal);
    return Array.isArray(transactions) ? transactions : [];
  } catch (err) {
    throwIfAborted(signal);
    logDebugError('Failed to fetch ION bridge payout evidence', err);
    return [];
  }
}

function hasPayoutEvidence({ activity, network, transactions }: {
  activity: PayoutCandidate;
  network: ApiNetwork;
  transactions: Transaction[];
}) {
  const config = BRIDGE_CONFIG[network];
  const actionHashes = new Set(activity.extra.chainTransactionHashes);
  const actionTransactions = transactions.filter((transaction) => actionHashes.has(transaction?.hash));
  const payout = findPayoutMessage({ activity, transactions: actionTransactions, multisig: config.multisig });
  return payout !== undefined && actionTransactions.some((transaction) => confirmsPayoutCredit(transaction, payout));
}

function findPayoutMessage({ activity, transactions, multisig }: {
  activity: PayoutCandidate;
  transactions: Transaction[];
  multisig: string;
}) {
  const { subId } = parseTxId(activity.id);
  const startLt = subId?.split('-')[0];
  if (!startLt || !/^\d+$/.test(startLt)) {
    return undefined;
  }

  const payouts = transactions.filter((transaction) => isBridgeExecution(transaction, activity.fromAddress, multisig))
    .flatMap((transaction) => transaction.out_msgs)
    .filter((message) => matchesPayoutActivity(message, { activity, startLt }));
  if (payouts.length !== 1) {
    return undefined;
  }

  const [payout] = payouts;
  const body = payout.message_content?.body;
  return typeof body === 'string' && readBridgePayoutReference(body) ? payout : undefined;
}

function isBridgeExecution(transaction: Transaction, bridgeAddress: string, multisig: string) {
  const { description, in_msg: incoming, out_msgs: outgoing, account } = transaction;
  return transaction.emulated === false && description?.type === 'ord' && description.aborted === false
    && description.compute_ph?.success === true && description.action?.success === true && Array.isArray(outgoing)
    && Boolean(incoming?.source && areIonAddressesEqual(incoming.source, multisig))
    && areIonAddressesEqual(account, bridgeAddress);
}

function matchesPayoutActivity(message: TransactionMessage, { activity, startLt }: {
  activity: PayoutCandidate;
  startLt: string;
}): message is PayoutMessage {
  return Boolean(message?.hash) && typeof message.source === 'string' && typeof message.destination === 'string'
    && message.created_lt === startLt && message.value === activity.amount.toString()
    && message.bounce === false && message.bounced === false
    && areIonAddressesEqual(message.source, activity.fromAddress)
    && areIonAddressesEqual(message.destination, activity.toAddress);
}

function confirmsPayoutCredit(transaction: Transaction, payout: PayoutMessage) {
  const { description, in_msg: incoming, out_msgs: outgoing, account } = transaction;
  if (transaction.emulated !== false || incoming?.hash !== payout.hash || incoming.value !== payout.value
    || incoming.created_lt !== payout.created_lt || incoming.bounce !== false || incoming.bounced !== false
    || !incoming.source || !areIonAddressesEqual(incoming.source, payout.source)
    || !incoming.destination || !areIonAddressesEqual(incoming.destination, payout.destination)
    || !areIonAddressesEqual(account, payout.destination) || transaction.end_status !== 'uninit'
    || !Array.isArray(outgoing) || outgoing.length !== 0) {
    return false;
  }

  // An uninitialized recipient can retain a non-bounceable payout even though its compute phase was skipped.
  return description?.type === 'ord' && description.aborted === true
    && description.compute_ph?.skipped === true && description.compute_ph.reason === 'no_state'
    && description.credit_ph?.credit === payout.value && hasFullPayoutBalanceIncrease(transaction, payout.value);
}

function hasFullPayoutBalanceIncrease(transaction: Transaction, payoutAmount: string) {
  const previousBalance = transaction.account_state_before?.balance;
  const newBalance = transaction.account_state_after?.balance;
  if (typeof newBalance !== 'string' || !/^\d+$/.test(newBalance)) {
    return false;
  }

  if (transaction.orig_status === 'nonexist') {
    // eslint-disable-next-line no-null/no-null -- The indexer reports a null balance for a nonexistent account.
    return previousBalance === null && newBalance === payoutAmount;
  }

  return transaction.orig_status === 'uninit' && typeof previousBalance === 'string' && /^\d+$/.test(previousBalance)
    && BigInt(newBalance) - BigInt(previousBalance) === BigInt(payoutAmount);
}

function getPayoutKey(activity: PayoutCandidate, network: ApiNetwork) {
  return JSON.stringify([network, activity.id, activity.fromAddress, activity.toAddress, activity.amount.toString(),
    [...activity.extra.chainTransactionHashes].sort()]);
}

function rememberPayout(key: string) {
  verifiedPayouts.add(key);
  if (verifiedPayouts.size > MAX_VERIFIED_PAYOUTS) {
    verifiedPayouts.delete(verifiedPayouts.values().next().value!);
  }
}
