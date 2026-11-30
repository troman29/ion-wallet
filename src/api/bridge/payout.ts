import { Cell } from '@ton/core';

const EVM_TRANSACTION_HASH_BITS = 256;
const EVM_LOG_INDEX_BITS = 16;

export function readBridgePayoutReference(body: string) {
  let cell: Cell;
  try {
    cell = Cell.fromBase64(body);
  } catch {
    // An invalid indexer BOC cannot prove a payout.
    return undefined;
  }

  if (cell.isExotic || cell.refs.length || cell.bits.length !== EVM_TRANSACTION_HASH_BITS + EVM_LOG_INDEX_BITS) {
    return undefined;
  }

  const slice = cell.beginParse();
  return readBridgePayoutBytes(slice.loadBuffer(cell.bits.length / 8));
}

export function readBridgePayoutBytes(bytes: Buffer) {
  const hashSize = EVM_TRANSACTION_HASH_BITS / 8;
  if (bytes.length !== hashSize + EVM_LOG_INDEX_BITS / 8) {
    return undefined;
  }

  return {
    transactionHash: `0x${bytes.subarray(0, hashSize).toString('hex')}`,
    logIndex: bytes.readUInt16BE(hashSize),
  };
}
