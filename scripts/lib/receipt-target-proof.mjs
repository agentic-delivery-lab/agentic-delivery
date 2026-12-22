import { createHmac, timingSafeEqual } from 'node:crypto';

export function receiptTargetProof(connectionUrl, direction, nonce) {
  if (typeof connectionUrl !== 'string' || connectionUrl.length < 32
    || !['request', 'response'].includes(direction) || !/^[0-9a-f]{64}$/.test(nonce ?? '')) {
    throw new Error('Invalid receipt target proof.');
  }
  return createHmac('sha256', connectionUrl).update(`receipt-target-v1:${direction}:${nonce}`).digest('hex');
}

export function validReceiptTargetProof(connectionUrl, direction, nonce, proof) {
  if (!/^[0-9a-f]{64}$/.test(proof ?? '')) return false;
  try {
    return timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(receiptTargetProof(connectionUrl, direction, nonce), 'hex'));
  } catch { return false; }
}
