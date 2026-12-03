import './transfer';
import '../ui/initial';

import { typify } from '../../../lib/teact/teactn';

import type { ActionPayloads, GlobalState } from '../../types';
import { ApiTransactionDraftError } from '../../../api/types';
import { TransferState } from '../../types';

import { IONCOIN } from '../../../config';
import { explainApiTransferFee } from '../../../util/fee/transferFee';
import { callApi } from '../../../api';
import { getGlobal, setGlobal } from '../../index';
import { INITIAL_STATE } from '../../initialState';

type TransferActions = Pick<ActionPayloads, 'fetchTransferFee' | 'submitTransferInitial'>;

jest.mock('../../../api');
jest.mock('../../../util/notificationSound', () => ({ initializeSounds: jest.fn() }));

const transferActions = typify<GlobalState, TransferActions>().getPromiseActions();
const accountId = '0-testnet';
const displayedBalance = 100_000_000_000n;
const fee = 12_000_000n;
const transfer = { tokenSlug: IONCOIN.slug, toAddress: 'synthetic-recipient', amount: displayedBalance - fee };
const explainedFee = explainApiTransferFee({ fee, realFee: fee, tokenSlug: IONCOIN.slug });

beforeEach(() => {
  jest.mocked(callApi).mockReset().mockImplementation((...args) => {
    const [method] = args;
    throw new Error(`Unexpected API call: ${method}`);
  });
  setGlobal({
    ...INITIAL_STATE,
    currentAccountId: accountId,
    byAccountId: { [accountId]: { balances: { bySlug: { [IONCOIN.slug]: displayedBalance } } } },
    currentTransfer: { ...transfer, state: TransferState.Initial },
  });
});

test('ION-99: a near-max draft rejected after a preview reports insufficient balance, not a fee change', async () => {
  jest.mocked(callApi)
    .mockResolvedValueOnce({ explainedFee })
    .mockResolvedValueOnce({ explainedFee, error: ApiTransactionDraftError.InsufficientBalance });

  await transferActions.fetchTransferFee(transfer);
  await transferActions.submitTransferInitial(transfer);

  expect(getGlobal()).toMatchObject({
    dialogs: [{ message: 'Insufficient balance' }],
    currentTransfer: { state: TransferState.Initial, isLoading: false, explainedFee },
  });
});

test('an accepted draft opens confirmation without sending the transfer', async () => {
  jest.mocked(callApi).mockResolvedValueOnce({ explainedFee, resolvedAddress: transfer.toAddress });

  await transferActions.submitTransferInitial(transfer);

  expect(getGlobal()).toMatchObject({
    dialogs: [],
    currentTransfer: { state: TransferState.Confirm, amount: transfer.amount, isLoading: false, explainedFee },
  });
});
