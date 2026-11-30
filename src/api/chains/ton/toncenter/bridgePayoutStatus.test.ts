import { Address, beginCell } from '@ton/core';

import type { CallContractAction, ServerSocketMessage, SocketFinality, Transaction } from './types';

import Deferred from '../../../../util/Deferred';
import { fetchJson } from '../../../../util/fetch';
import { BRIDGE_CONFIG } from '../../../bridge/config';
import { setEnvironment } from '../../../environment';
import { ApiServerError } from '../../../errors';
import { fetchActions, parseActions, parseActionsToActivities } from './actions';
import { ActivityStream } from './activityStream';
import { createPayoutEvidenceFromTrace } from './bridgePayoutEvidence';

jest.mock('../../../../config', () => ({
  ...jest.requireActual('../../../../config'),
  NO_WEBSOCKET: false,
}));

jest.mock('../../../../util/fetch', () => ({
  ...jest.requireActual('../../../../util/fetch'),
  fetchJson: jest.fn(),
}));

const NETWORK = 'mainnet';
const { bridge, multisig } = BRIDGE_CONFIG[NETWORK];
const RECEIVER = new Address(0, Buffer.alloc(32, 4));
const WALLET = RECEIVER.toString({ bounceable: false });
const BODY = beginCell().storeBuffer(Buffer.alloc(32, 10)).storeUint(6, 16).endCell().toBoc().toString('base64');
const PAYOUT = '42000000000';
const START_LT = '10002';
const FETCH_JSON = jest.mocked(fetchJson);
const PARSE_OPTIONS = { network: NETWORK, walletAddress: WALLET, addressBook: {}, metadata: {} } as const;

beforeAll(() => setEnvironment({}));
beforeEach(() => FETCH_JSON.mockReset());

it('shows the non-bounced credit to an uninitialized wallet as completed (ION-97)', async () => {
  const { action, bridgeTx, recipientTx } = makePayout('credited');
  mockHistory([action], [bridgeTx, recipientTx]);

  expect(await fetchHistory()).toEqual([{ ...parseRawActivity(action), status: 'completed' }]);
});

it.each<[string, (transaction: Transaction) => void]>([
  ['different message hash', (transaction) => { transaction.in_msg.hash = transactionHash('unrelated'); }],

  ['unproven credit', (transaction) => { delete transaction.description.credit_ph; }],
  ['malformed credit', (transaction) => { transaction.description.credit_ph = { credit: 'not a number' }; }],
  ['no retained balance', (transaction) => { transaction.account_state_after.balance = '0'; }],
  ['emulated evidence', (transaction) => { transaction.emulated = true; }],
  ['a real VM failure', (transaction) => { transaction.description.compute_ph.skipped = false; }],
])('keeps a raw failed action for %s', async (scenario, changeRecipient) => {
  const { action, recipientTx, bridgeTx } = makePayout(scenario);
  changeRecipient(recipientTx);
  mockHistory([action], [bridgeTx, recipientTx]);

  expect(await fetchHistory()).toEqual([parseRawActivity(action)]);
});

it.each(['bounce', 'bounced'] as const)('keeps a payout with %s set as failed', async (flag) => {
  const { action, bridgeTx, recipientTx } = makePayout(flag);
  bridgeTx.out_msgs[0][flag] = true;
  mockHistory([action], [bridgeTx, recipientTx]);

  expect(await fetchHistory()).toEqual([parseRawActivity(action)]);
});

it('does not match the same recipient and amount from another action of the same trace', async () => {
  const { action, bridgeTx, recipientTx } = makePayout('distinct action', '10003');
  mockHistory([action], [bridgeTx, recipientTx]);

  expect(await fetchHistory()).toEqual([parseRawActivity(action)]);
});

it('keeps the raw action when the indexer request fails', async () => {
  const { action } = makePayout('unavailable');
  FETCH_JSON.mockResolvedValueOnce({ actions: [action] }).mockRejectedValueOnce(new ApiServerError('Unavailable'));

  expect(await fetchHistory()).toEqual([parseRawActivity(action)]);
});

it('batches candidate hashes and reuses verified evidence on repeated finalized updates', async () => {
  const first = makePayout('first');
  const second = makePayout('second');
  mockHistory([first.action, second.action], [first.bridgeTx, first.recipientTx, second.bridgeTx, second.recipientTx]);
  await fetchHistory();
  const repeated = await fetchHistory();

  expect({ statuses: repeated.map(({ status }) => status), requests: payoutRequestCount() }).toEqual({
    statuses: ['completed', 'completed'],
    requests: 1,
  });
});

it('keeps the incomplete candidate while reconciling other rows in the same batch', async () => {
  const complete = makePayout('complete');
  const incomplete = makePayout('incomplete');
  const truncatedTx = { hash: incomplete.recipientTx.hash, in_msg: { hash: incomplete.recipientTx.in_msg.hash } };
  mockHistory([complete.action, incomplete.action], [complete.bridgeTx, complete.recipientTx,
    incomplete.bridgeTx, truncatedTx]);

  expect(await fetchHistory()).toEqual(expect.arrayContaining([
    { ...parseRawActivity(complete.action), status: 'completed' }, parseRawActivity(incomplete.action),
  ]));
});

it('reconciles the same action from raw detail trace evidence without a request', () => {
  const { action, bridgeTx, recipientTx } = makePayout('detail trace');
  const actions = [action];
  const context = { ...PARSE_OPTIONS, actions };
  const bridgePayoutEvidence = createPayoutEvidenceFromTrace(makeTrace(bridgeTx, recipientTx), context);
  const [parsed] = parseActions(actions, { ...PARSE_OPTIONS, bridgePayoutEvidence });

  expect(parsed).toMatchObject({ action: { success: false }, activities: [{ status: 'completed' }] });
});

it('does not promote a non-final trace or contact the indexer', () => {
  const { action, bridgeTx, recipientTx } = makePayout('incomplete trace');
  const actions = [action];
  const trace = { ...makeTrace(bridgeTx, recipientTx), is_incomplete: true };
  const bridgePayoutEvidence = createPayoutEvidenceFromTrace(trace, { ...PARSE_OPTIONS, actions });

  expect(parseActionsToActivities(actions, { ...PARSE_OPTIONS, bridgePayoutEvidence }))
    .toEqual([parseRawActivity(action)]);
  expect(FETCH_JSON).not.toHaveBeenCalled();
});

it.each<[SocketFinality, string]>([['pending', 'pending'], ['confirmed', 'confirmed'], ['signed', 'confirmed']])(
  'does not promote a %s action even when evidence is available', (finality, status) => {
    const { action, bridgeTx, recipientTx } = makePayout(finality);
    const actions = [action];
    const bridgePayoutEvidence = createPayoutEvidenceFromTrace(makeTrace(bridgeTx, recipientTx), {
      ...PARSE_OPTIONS, actions,
    });

    expect(parseActionsToActivities(actions, {
      ...PARSE_OPTIONS, bridgePayoutEvidence, finality, isPending: finality === 'pending',
    })).toMatchObject([{ status }]);
  },
);

it('isolates malformed addresses in the raw evidence', async () => {
  const { action, bridgeTx, recipientTx } = makePayout('invalid address');
  const malformedRecord = { ...recipientTx, account: `0:${'g1'.repeat(32)}` };
  mockHistory([action], [bridgeTx, malformedRecord]);

  expect(await fetchHistory()).toEqual([parseRawActivity(action)]);
});

it('does not fetch evidence for incoming transfers from another sender', async () => {
  const { action } = makePayout('ordinary transfer');
  const ordinary = { ...action, details: { ...action.details, source: RECEIVER.toRawString() } };
  mockHistory([ordinary], []);

  await fetchHistory();
  expect(payoutRequestCount()).toBe(0);
});

it('preserves finalized socket order and drops an invalidated payout without delaying pending updates', async () => {
  const payout = makePayout('socket payout');
  const invalidated = makePayout('socket invalidated', '10000');
  invalidated.action.end_utime -= 1;
  const ordinary = makePayout('socket ordinary', '10003');
  ordinary.action.details.source = Address.parse(multisig).toRawString();
  ordinary.action.end_utime += 1;
  const proof = new Deferred<{ transactions: Transaction[] }>();
  FETCH_JSON.mockImplementation((url) => String(url).endsWith('/transactions')
    ? proof.promise : Promise.resolve({ actions: [] }));

  await withActivityStream(async (socket, stream) => {
    const reports: string[][] = [];
    stream.onUpdate((finalized, pending) => {
      reports.push(finalized.length ? finalized.map(({ status }) => status) : pending.map(({ status }) => status));
    });
    socket.receive(socketAction(payout.action, 'finalized'));
    await jest.advanceTimersByTimeAsync(0);
    expect(payoutRequestCount()).toBe(1);
    socket.receive(socketAction(ordinary.action, 'pending'));
    socket.receive(socketAction(ordinary.action, 'finalized'));
    socket.receive(socketAction(invalidated.action, 'finalized'));
    // A later non-final frame registers the address for invalidation notifications.
    socket.receive(socketAction(invalidated.action, 'pending'));
    socket.receive({ type: 'trace_invalidated', trace_external_hash_norm: invalidated.action.trace_external_hash });
    expect(reports).toEqual([['pending'], ['pending', 'pending'], ['pending']]);

    reports.length = 0;
    proof.resolve({ transactions: [payout.bridgeTx, payout.recipientTx] });
    await jest.advanceTimersByTimeAsync(0);
    expect({ reports, payoutRequests: payoutRequestCount() }).toEqual({
      reports: [['completed'], ['failed']],
      payoutRequests: 1,
    });
  });
});

class FixtureSocket {
  static socket: FixtureSocket;

  onopen?: () => void;

  onmessage?: (event: { data: string }) => void;

  constructor() {
    FixtureSocket.socket = this;
  }

  send() { }

  close() { }

  receive(message: ServerSocketMessage) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

async function withActivityStream(run: (socket: FixtureSocket, stream: ActivityStream) => Promise<void>) {
  jest.useFakeTimers();
  const browserSocket = jest.spyOn(globalThis, 'WebSocket').mockImplementation(
    () => new FixtureSocket() as unknown as WebSocket,
  );
  const stream = new ActivityStream(NETWORK, WALLET, undefined, {
    minPollDelay: 1_000, pollingPeriod: 60_000, forcedPollingPeriod: 60_000,
  });
  try {
    await jest.advanceTimersByTimeAsync(1_000);
    const socket = FixtureSocket.socket;
    socket.onopen?.();
    socket.receive({ status: 'subscribed' });
    await jest.advanceTimersByTimeAsync(0);
    await run(socket, stream);
  } finally {
    stream.destroy();
    await jest.advanceTimersByTimeAsync(1_000);
    browserSocket.mockRestore();
    jest.useRealTimers();
  }
}

function socketAction(action: CallContractAction, finality: SocketFinality): ServerSocketMessage {
  return {
    type: 'actions', finality, trace_external_hash_norm: action.trace_external_hash,
    actions: [{
      ...action, accounts: [action.details.destination], trace_external_hash_norm: action.trace_external_hash,
    }],
    address_book: { [action.details.destination]: { user_friendly: WALLET, domain: 'Fixture' } },
    metadata: {},
  };
}

function mockHistory(actions: CallContractAction[], transactions: unknown[]) {
  FETCH_JSON.mockImplementation((url) => Promise.resolve(
    String(url).endsWith('/actions') ? { actions } : { transactions },
  ));
}

function fetchHistory() {
  return fetchActions({ network: NETWORK, walletAddress: WALLET, filter: { address: WALLET }, limit: 50 });
}

function payoutRequestCount() {
  return FETCH_JSON.mock.calls.filter(([url]) => String(url).endsWith('/transactions')).length;
}

function parseRawActivity(action: CallContractAction) {
  return parseActionsToActivities([action], PARSE_OPTIONS)[0];
}

function makeTrace(bridgeTx: Transaction, recipientTx: Transaction) {
  return {
    is_incomplete: false,
    trace_info: { trace_state: 'complete', pending_messages: 0 },
    transactions: { [bridgeTx.hash]: bridgeTx, [recipientTx.hash]: recipientTx },
  };
}

function makePayout(label: string, startLt = START_LT) {
  const bridgeRaw = Address.parse(bridge).toRawString();
  const receiverRaw = RECEIVER.toRawString();
  const message = {
    hash: transactionHash(`message:${label}`),
    source: bridgeRaw,
    destination: receiverRaw,
    value: PAYOUT,
    created_lt: START_LT,
    bounce: false,
    bounced: false,
    message_content: { body: BODY },
  };
  const bridgeTx = {
    hash: transactionHash(`bridge:${label}`),
    account: bridgeRaw,
    emulated: false,
    in_msg: { source: Address.parse(multisig).toRawString() },
    out_msgs: [message],
    description: { type: 'ord', aborted: false, compute_ph: { success: true }, action: { success: true } },
  } as Transaction;
  const recipientTx = {
    hash: transactionHash(`recipient:${label}`),
    account: receiverRaw,
    emulated: false,
    in_msg: { ...message },
    out_msgs: [],
    orig_status: 'nonexist',
    end_status: 'uninit',
    account_state_before: { balance: null }, // eslint-disable-line no-null/no-null
    account_state_after: { balance: PAYOUT },
    description: { type: 'ord', aborted: true, compute_ph: { skipped: true, reason: 'no_state' },
      credit_ph: { credit: PAYOUT } },
  } as unknown as Transaction;
  const action = {
    type: 'call_contract', action_id: label, trace_id: transactionHash(`trace:${label}`),
    trace_external_hash: transactionHash(`external:${label}`),
    start_lt: startLt, end_utime: 1_800_000_000, success: false,
    transactions: [bridgeTx.hash, recipientTx.hash],
    details: { source: bridgeRaw, destination: receiverRaw, value: PAYOUT, opcode: '0x0a0a0a0a' },
  } as CallContractAction;
  return { action, bridgeTx, recipientTx };
}

function transactionHash(label: string) {
  const hashBytes = Buffer.alloc(32);
  hashBytes.write(label);
  return hashBytes.toString('base64');
}
