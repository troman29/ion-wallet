import { Address } from '@ton/core';
import { z } from 'zod';

import type { ApiNetwork } from '../../../types';
import type { AnyAction, CallContractAction } from './types';

import { readBridgePayoutReference } from '../util/bridgePayout';
import { parseAddress } from '../util/tonCore';
import { BRIDGE_CONFIG } from '../../../bridge/config';

type PayoutCandidate = z.infer<typeof payoutCandidateSchema>;
type BridgeExecution = z.infer<typeof bridgeExecutionSchema>;
type RecipientCredit = z.infer<typeof recipientCreditSchema>;

export type BridgePayoutContext = { network: ApiNetwork; actions: AnyAction[]; walletAddress: string };
export type BridgePayoutEvidence = ReadonlyMap<string, string>;

const tonAddress = z.string().transform((address, context) => {
  const { address: parsed } = parseAddress(address);
  if (!parsed) {
    context.addIssue({ code: 'custom', message: 'Invalid TON address' });
    return z.NEVER;
  }
  return parsed.toRawString();
});
const hash = z.string().regex(/^[A-Za-z0-9+/]{43}=$/);
const logicalTime = z.string().regex(/^\d+$/);
const coins = z.string().regex(/^\d+$/);
const positiveCoins = z.string().regex(/^\d*[1-9]\d*$/);

const payoutCandidateSchema = z.object({
  action_id: z.string().min(1),
  start_lt: logicalTime,
  details: z.object({ source: tonAddress, destination: tonAddress, value: positiveCoins }),
  transactions: z.array(hash).min(2),
});

const payoutMessage = z.object({
  hash,
  created_lt: logicalTime,
  source: tonAddress,
  destination: tonAddress,
  value: positiveCoins,
  bounce: z.boolean(),
  bounced: z.boolean(),
  message_content: z.object({ body: z.string() }),
});

const onChainTransaction = z.object({ hash, account: tonAddress, emulated: z.boolean() });
const bridgeExecutionSchema = onChainTransaction.extend({
  description: z.object({
    type: z.string(),
    aborted: z.boolean(),
    compute_ph: z.object({ success: z.boolean() }),
    action: z.object({ success: z.boolean() }),
  }),
  in_msg: z.object({ source: tonAddress }),
  out_msgs: z.array(z.unknown()),
});
const recipientCreditSchema = onChainTransaction.extend({
  description: z.object({
    compute_ph: z.object({ skipped: z.boolean(), reason: z.string() }),
    credit_ph: z.object({ credit: positiveCoins }),
  }),
  in_msg: z.object({ hash }),
  orig_status: z.string(),
  end_status: z.string(),
  account_state_before: z.object({ balance: coins.nullable() }),
  account_state_after: z.object({ balance: coins }),
});
const transactionPageSchema = z.object({ transactions: z.array(z.unknown()) });
const finalizedTraceSchema = z.object({
  is_incomplete: z.literal(false),
  trace_info: z.object({ trace_state: z.literal('complete'), pending_messages: z.literal(0) }),
  transactions: z.record(z.unknown()),
});
const payoutContracts = {
  mainnet: normalizeContracts(BRIDGE_CONFIG.mainnet),
  testnet: normalizeContracts(BRIDGE_CONFIG.testnet),
};

export function getPayoutCandidates({ actions, network, walletAddress }: BridgePayoutContext) {
  const wallet = tonAddress.safeParse(walletAddress);
  return actions.flatMap((action) => {
    if (action?.type !== 'call_contract' || action.success !== false || !wallet.success) {
      return [];
    }

    const candidate = payoutCandidateSchema.safeParse(action);
    if (!candidate.success) {
      return [];
    }

    const { source, destination } = candidate.data.details;
    return source === payoutContracts[network].bridge && destination === wallet.data ? [candidate.data] : [];
  });
}

export function createPayoutEvidenceFromPage(response: unknown, context: BridgePayoutContext) {
  const page = transactionPageSchema.safeParse(response);
  return page.success ? findPayoutEvidence({ ...context, transactions: page.data.transactions }) : undefined;
}

export function createPayoutEvidenceFromTrace(rawTrace: unknown, context: BridgePayoutContext) {
  const trace = finalizedTraceSchema.safeParse(rawTrace);
  return trace.success
    ? findPayoutEvidence({ ...context, transactions: Object.values(trace.data.transactions) }) : undefined;
}

export function hasBridgePayoutEvidence(action: CallContractAction, evidence: BridgePayoutEvidence) {
  const candidate = payoutCandidateSchema.safeParse(action);
  return candidate.success && evidence.has(getPayoutEvidenceKey(candidate.data));
}

export function getPayoutEvidenceKey(candidate: PayoutCandidate) {
  const { action_id: actionId, start_lt: startLt, details, transactions } = candidate;
  const { source, destination, value } = details;
  return JSON.stringify([actionId, startLt, source, destination, value, [...transactions].sort()]);
}

function findPayoutEvidence({ transactions, ...context }: BridgePayoutContext & { transactions: unknown[] }) {
  const candidates = getPayoutCandidates(context);
  const evidence = new Map<string, string>();
  if (!candidates.length) {
    return evidence;
  }

  const bridgeTransactions = parseRows(bridgeExecutionSchema, transactions)
    .filter((transaction) => isBridgeExecution(transaction, context.network));
  const recipientTransactions = parseRows(recipientCreditSchema, transactions);
  for (const candidate of candidates) {
    const messageHash = findCreditedMessage({ candidate, bridgeTransactions, recipientTransactions });
    if (messageHash !== undefined) {
      evidence.set(getPayoutEvidenceKey(candidate), messageHash);
    }
  }
  return evidence;
}

function findCreditedMessage({ candidate, bridgeTransactions, recipientTransactions }: {
  candidate: PayoutCandidate;
  bridgeTransactions: BridgeExecution[];
  recipientTransactions: RecipientCredit[];
}) {
  const actionHashes = new Set(candidate.transactions);
  const payouts = bridgeTransactions.filter((transaction) => actionHashes.has(transaction.hash))
    .flatMap((transaction) => parseRows(payoutMessage, transaction.out_msgs))
    .filter((message) => matchesActionMessage(candidate, message));
  if (payouts.length !== 1) {
    return undefined;
  }

  const [payout] = payouts;
  const recipient = recipientTransactions.find((transaction) => actionHashes.has(transaction.hash)
    && transaction.in_msg.hash === payout.hash && transaction.account === payout.destination);
  return recipient && retainedFullCredit(recipient, payout.value) ? payout.hash : undefined;
}

function matchesActionMessage(candidate: PayoutCandidate, message: z.infer<typeof payoutMessage>) {
  const { source, destination, value } = candidate.details;
  // Логическое время различает переводы на одинаковую сумму внутри одной трассы.
  if (message.created_lt !== candidate.start_lt || message.source !== source || message.destination !== destination
    || message.value !== value) {
    return false;
  }

  // Возврат не доказывает доставку выплаты.
  if (message.bounce || message.bounced) {
    return false;
  }
  return Boolean(readBridgePayoutReference(message.message_content.body));
}

function isBridgeExecution(transaction: BridgeExecution, network: ApiNetwork) {
  const { bridge, multisig } = payoutContracts[network];
  const { description, in_msg: incoming } = transaction;
  // Только настроенный multisig может подтвердить происхождение выплаты.
  if (transaction.account !== bridge || incoming.source !== multisig || transaction.emulated) {
    return false;
  }
  return description.type === 'ord' && !description.aborted && description.compute_ph.success
    && description.action.success;
}

function retainedFullCredit(transaction: RecipientCredit, payoutAmount: string) {
  const { description, emulated, end_status: endStatus } = transaction;
  const { compute_ph: compute, credit_ph: credit } = description;

  // Доказательство должно описывать запись реестра, а не прогноз.
  if (emulated) {
    return false;
  }

  // Поддерживаем только отсутствие кода, а не ошибку его выполнения.
  if (endStatus !== 'uninit' || !compute.skipped || compute.reason !== 'no_state') {
    return false;
  }

  // Учитываем выплату только целиком: отсутствие bounce само по себе не доказывает зачисление.
  if (credit.credit !== payoutAmount) {
    return false;
  }
  return hasFullBalanceIncrease(transaction, payoutAmount);
}

function hasFullBalanceIncrease(transaction: RecipientCredit, payoutAmount: string) {
  const before = transaction.account_state_before.balance;
  const after = transaction.account_state_after.balance;
  // eslint-disable-next-line no-null/no-null -- ION reports null for the nonexistent account balance.
  if (before === null) {
    return transaction.orig_status === 'nonexist' && after === payoutAmount;
  }
  return transaction.orig_status === 'uninit' && BigInt(after) - BigInt(before) === BigInt(payoutAmount);
}

function parseRows<Output>(schema: z.ZodType<Output, z.ZodTypeDef, unknown>, rows: unknown[]): Output[] {
  return rows.flatMap((row) => {
    const parsed = schema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
}

function normalizeContracts(config: typeof BRIDGE_CONFIG[ApiNetwork]) {
  return { bridge: Address.parse(config.bridge).toRawString(), multisig: Address.parse(config.multisig).toRawString() };
}
