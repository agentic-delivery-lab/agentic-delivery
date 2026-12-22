import { receiptTargetProof, validReceiptTargetProof } from '../../scripts/lib/receipt-target-proof.mjs';

export function receiptTargetResponse({ method, nonce, proof, connectionUrl }) {
  if (method !== 'POST' || !validReceiptTargetProof(connectionUrl, 'request', nonce, proof)) {
    return { status: 404, body: {} };
  }
  return { status: 200, body: { proof: receiptTargetProof(connectionUrl, 'response', nonce) } };
}

export default function handler(req, res) {
  const result = receiptTargetResponse({ method: req.method, nonce: req.headers['x-receipt-nonce'],
    proof: req.headers['x-receipt-proof'], connectionUrl: process.env.AGENTIC_DELIVERY_REPLAY_DATABASE_URL });
  res.statusCode = result.status;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  return res.end(JSON.stringify(result.body));
}
