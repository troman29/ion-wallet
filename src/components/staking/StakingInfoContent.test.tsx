import React from '../../lib/teact/teact';
import TeactDOM from '../../lib/teact/teact-dom';
import { setGlobal } from '../../global';

import type { AccountType } from '../../global/types';

import { DEFAULT_STAKING_STATE, IONCOIN, NEW_STAKE_DISABLED_TOKEN_SLUGS } from '../../config';
import { INITIAL_STATE } from '../../global/initialState';
import { waitForCondition } from '../../../tests/util/async';

import StakingInfoContent from './StakingInfoContent';

const ACCOUNT_ID = '0-mainnet';
const PENDING_UNSTAKE_AMOUNT = 1_000_000_000n;
const PAYOUT_TIME = Date.UTC(2030, 0, 1);
const PENDING_UNSTAKE_TEXT = 'You will receive your unstaked';

jest.mock('../../config', () => ({
  ...jest.requireActual('../../config'),
  NEW_STAKE_DISABLED_TOKEN_SLUGS: new Set<string>(),
}));

let root: HTMLDivElement;

beforeEach(() => {
  root = document.createElement('div');
  document.body.append(root);
});

afterEach(() => {
  TeactDOM.render(undefined, root);
  root.remove();
  (NEW_STAKE_DISABLED_TOKEN_SLUGS as Set<string>).clear();
});

it('offers Stake More next to the pending withdrawal status but no new withdrawal (ION-92)', async () => {
  await renderStakingInfo({ unstakeRequestAmount: PENDING_UNSTAKE_AMOUNT });

  expect(root.textContent).toContain(PENDING_UNSTAKE_TEXT);
  expect(findButton('Stake More')?.disabled).toBe(false);
  expect(findButton('Unstake')).toBeUndefined();
});

it('leaves Stake More and Unstake enabled without a pending withdrawal', async () => {
  await renderStakingInfo({ unstakeRequestAmount: 0n });

  expect(root.textContent).not.toContain(PENDING_UNSTAKE_TEXT);
  expect(findButton('Stake More')?.disabled).toBe(false);
  expect(findButton('Unstake')?.disabled).toBe(false);
});

it.each([
  { scenario: 'watch-only wallet', accountType: 'view', blockedSlugs: [] },
  { scenario: 'token closed for new stakes', accountType: 'mnemonic', blockedSlugs: [IONCOIN.slug] },
] as const)('shows only the pending status for a $scenario', async ({ accountType, blockedSlugs }) => {
  const disabledSlugs = NEW_STAKE_DISABLED_TOKEN_SLUGS as Set<string>;
  blockedSlugs.forEach((slug) => disabledSlugs.add(slug));
  await renderStakingInfo({ unstakeRequestAmount: PENDING_UNSTAKE_AMOUNT, accountType });

  expect(root.textContent).toContain(PENDING_UNSTAKE_TEXT);
  expect(findButton('Stake More')).toBeUndefined();
  expect(findButton('Unstake')).toBeUndefined();
});

async function renderStakingInfo({
  unstakeRequestAmount,
  accountType = 'mnemonic',
}: {
  unstakeRequestAmount: bigint;
  accountType?: AccountType;
}) {
  const stakingState = {
    ...DEFAULT_STAKING_STATE, balance: PENDING_UNSTAKE_AMOUNT, unstakeRequestAmount, end: PAYOUT_TIME,
  };
  setGlobal({
    ...INITIAL_STATE,
    currentAccountId: ACCOUNT_ID,
    accounts: { byId: { [ACCOUNT_ID]: { type: accountType, byChain: { ton: { address: 'test-address' } } } } },
    byAccountId: {
      [ACCOUNT_ID]: {
        balances: { bySlug: { [IONCOIN.slug]: PENDING_UNSTAKE_AMOUNT } },
        staking: { stakingId: stakingState.id, stateById: { [stakingState.id]: stakingState } },
      },
    },
  });
  TeactDOM.render(<StakingInfoContent isActive />, root);
  await waitForCondition(() => root.textContent?.includes('Currently Staked') === true);
}

function findButton(label: string) {
  return Array.from(root.querySelectorAll('button')).find((button) => button.textContent === label);
}
