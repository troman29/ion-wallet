import type { ApiActivity, ApiFetchTransactionByIdOptions } from '../../types';

import { logDebugError } from '../../../util/logs';
import { parseActionsToActivities } from './toncenter/actions';
import { createPayoutEvidenceFromTrace } from './toncenter/bridgePayoutEvidence';
import { fillAddressBookNames } from './toncenter/dnsNames';
import { fillDnsNftMetadata } from './toncenter/dnsNftMetadata';
import { TRACE_ACTIVITY_RULES } from './toncenter/technicalChildRules';
import { getHiddenActivityIdsByOutput } from './toncenter/traceActivityProjection';
import { fetchTraceByIdOrHash, fetchTraceByTxHash } from './toncenter/traces';
import { fillActivityDetails } from './activities';
import { parseTrace } from './traces';

/**
 * Fetches transaction/trace info by hash or trace ID for deeplink viewing.
 * Returns all activities from a transaction, regardless of which wallet initiated it.
 * `walletAddress` is only used for determining the isIncoming perspective.
 * For TON, `txId` can be either a trace_id or msg_hash.
 */
export async function fetchTransactionById(
  { network, walletAddress, ...options }: ApiFetchTransactionByIdOptions,
): Promise<ApiActivity[]> {
  const isTxId = 'txId' in options;

  try {
    const { trace, addressBook, metadata } = isTxId
      ? await fetchTraceByIdOrHash({ network, txId: options.txId })
      : await fetchTraceByTxHash({ network, txHash: options.txHash });

    if (!trace || !trace.actions?.length) {
      return [];
    }

    await Promise.all([
      fillAddressBookNames(network, addressBook),
      fillDnsNftMetadata(network, trace.actions, metadata),
    ]);

    const bridgePayoutEvidence = createPayoutEvidenceFromTrace(trace, {
      network, walletAddress, actions: trace.actions,
    });
    let activities = parseActionsToActivities(trace.actions, {
      network,
      walletAddress,
      addressBook,
      metadata,
      bridgePayoutEvidence,
    });

    try {
      const parsedTrace = parseTrace({
        network,
        walletAddress,
        actions: trace.actions,
        traceDetail: trace.trace,
        addressBook,
        metadata,
        transactions: trace.transactions,
        bridgePayoutEvidence,
      });
      const hiddenIds = getHiddenActivityIdsByOutput(parsedTrace, TRACE_ACTIVITY_RULES);
      activities = activities.filter(({ id }) => !hiddenIds.has(id));
    } catch (err) {
      logDebugError('fetchTransactionById.projectTraceActivities', err);
    }

    /*
      Populate fee details for activities that require them.
      We need to parse the trace using the activity's initiator address, not the viewer's wallet,
      because `parseTrace` filters actions by the wallet address - therefore, actions with other initiators will be missing.
      Also, we omit the `ourFee` field to avoid duplication (`ourFee` will be presented as its own activity).
    */
    return activities.map((activity) => {
      if (activity.kind !== 'transaction' || !activity.shouldLoadDetails) {
        return activity;
      }

      try {
        let initiatorAddress = activity.fromAddress;

        if (initiatorAddress.startsWith('0:')) {
          const userFriendly = addressBook[initiatorAddress]?.user_friendly;

          if (userFriendly) {
            initiatorAddress = userFriendly;
          }
        }

        const parsedTrace = parseTrace({
          network,
          walletAddress: initiatorAddress,
          actions: trace.actions,
          traceDetail: trace.trace,
          addressBook,
          metadata,
          transactions: trace.transactions,
        });

        const filledActivity = fillActivityDetails(activity, parsedTrace);

        return filledActivity;
      } catch (err) {
        logDebugError('fetchTransactionById.fillActivityDetails', activity.id, err);

        return activity;
      }
    });
  } catch (err) {
    logDebugError('fetchTransactionById', 'ton', err);
    return [];
  }
}
