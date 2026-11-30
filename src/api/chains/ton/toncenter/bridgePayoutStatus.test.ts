import { Address, beginCell } from '@ton/core';

import type { CallContractAction, Transaction } from './types';

import { fetchJson } from '../../../../util/fetch';
import { BRIDGE_CONFIG } from '../../../bridge/config';
import { setEnvironment } from '../../../environment';
import { parseActionsToActivities } from './actions';
import { applyBridgePayoutEvidence, resolveBridgePayouts } from './bridgePayoutStatus';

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

beforeAll(() => setEnvironment({}));
beforeEach(() => FETCH_JSON.mockReset());

it('shows the non-bounced credit to an uninitialized wallet as completed (ION-97)', async () => {
  const fixture = makePayout('credited');
  FETCH_JSON.mockResolvedValue({ transactions: [fixture.recipientTx, fixture.bridgeTx] });

  expect(await resolveBridgePayouts({ network: NETWORK, activities: [fixture.activity] })).toEqual([
    { ...fixture.activity, status: 'completed' },
  ]);
});

it.each<[string, (transaction: Transaction) => void]>([
  ['different message hash', (transaction) => { transaction.in_msg.hash = transactionHash('unrelated'); }],
  ['bounced message', (transaction) => { transaction.in_msg.bounced = true; }],
  ['bounceable message', (transaction) => { transaction.in_msg.bounce = true; }],
  ['unproven credit', (transaction) => { delete transaction.description.credit_ph; }],
  ['no retained balance', (transaction) => { transaction.account_state_after.balance = '0'; }],
  ['emulated evidence', (transaction) => { transaction.emulated = true; }],
  ['a real VM failure', (transaction) => { transaction.description.compute_ph.skipped = false; }],
])('keeps a raw failed action for %s', async (scenario, changeRecipient) => {
  const { activity, recipientTx, bridgeTx } = makePayout(scenario);
  changeRecipient(recipientTx);
  FETCH_JSON.mockResolvedValue({ transactions: [bridgeTx, recipientTx] });

  expect(await resolveBridgePayouts({ network: NETWORK, activities: [activity] })).toEqual([activity]);
});

it('does not match the same recipient and amount from another action of the same trace', async () => {
  const { activity, bridgeTx, recipientTx } = makePayout('distinct action', '10003');
  FETCH_JSON.mockResolvedValue({ transactions: [bridgeTx, recipientTx] });

  expect(await resolveBridgePayouts({ network: NETWORK, activities: [activity] })).toEqual([activity]);
});

it('keeps the raw action when the indexer request fails', async () => {
  const { activity } = makePayout('unavailable');
  FETCH_JSON.mockRejectedValue(new Error('Unavailable'));

  expect(await resolveBridgePayouts({ network: NETWORK, activities: [activity] })).toEqual([activity]);
});

it('batches candidate hashes and reuses verified evidence on repeated finalized updates', async () => {
  const first = makePayout('first');
  const second = makePayout('second');
  FETCH_JSON.mockResolvedValue({
    transactions: [first.bridgeTx, first.recipientTx, second.bridgeTx, second.recipientTx],
  });
  const options = { network: NETWORK, activities: [first.activity, second.activity] } satisfies
    Parameters<typeof resolveBridgePayouts>[0];
  await resolveBridgePayouts(options);
  const repeated = await resolveBridgePayouts(options);

  expect({ statuses: repeated.map(({ status }) => status), requests: FETCH_JSON.mock.calls.length }).toEqual({
    statuses: ['completed', 'completed'],
    requests: 1,
  });
});

it('keeps the incomplete candidate while reconciling other rows in the same batch', async () => {
  const complete = makePayout('complete');
  const incomplete = makePayout('incomplete');
  const truncatedTx = { hash: incomplete.recipientTx.hash, in_msg: { hash: incomplete.recipientTx.in_msg.hash } };
  FETCH_JSON.mockResolvedValue({
    transactions: [complete.bridgeTx, complete.recipientTx, incomplete.bridgeTx, truncatedTx],
  });

  expect(await resolveBridgePayouts({ network: NETWORK, activities: [complete.activity, incomplete.activity] }))
    .toEqual([{ ...complete.activity, status: 'completed' }, incomplete.activity]);
});

it('reconciles the same action from raw detail trace evidence without a request', () => {
  const { activity, bridgeTx, recipientTx } = makePayout('detail trace');
  expect(applyBridgePayoutEvidence({ network: NETWORK, activities: [activity], transactions: [bridgeTx, recipientTx] }))
    .toEqual([{ ...activity, status: 'completed' }]);
});

it('does not fetch evidence for incoming transfers from another sender', async () => {
  const { activity } = makePayout('ordinary transfer');
  const ordinary = { ...activity, fromAddress: WALLET };
  await resolveBridgePayouts({ network: NETWORK, activities: [ordinary] });

  expect(FETCH_JSON).not.toHaveBeenCalled();
});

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
    start_lt: startLt, end_utime: 1_800_000_000, success: false,
    transactions: [bridgeTx.hash, recipientTx.hash],
    details: { source: bridgeRaw, destination: receiverRaw, value: PAYOUT, opcode: '0x0a0a0a0a' },
  } as CallContractAction;
  const [activity] = parseActionsToActivities([action], {
    network: NETWORK, walletAddress: WALLET, addressBook: {}, metadata: {},
  });

  return { activity, bridgeTx, recipientTx };
}

function transactionHash(label: string) {
  const hashBytes = Buffer.alloc(32);
  hashBytes.write(label);
  return hashBytes.toString('base64');
}
