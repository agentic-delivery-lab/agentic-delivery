// agentic-primitive: {"id":"dispatch-queue-admission-step","kind":"script","enforcement":"deterministic","adrs":["ADR-0018"],"domains":["agentic-delivery-control-plane"]}
import { appendFile, readFile } from 'node:fs/promises';
import { unwrapRepositoryDispatchClientPayload } from './lib/repository-dispatch-transport.mjs';
import { issueDispatchQueueAdmission } from './lib/dispatch-queue-admission.mjs';

if (process.env.GITHUB_EVENT_NAME !== 'repository_dispatch' || !process.env.GITHUB_OUTPUT) {
  throw new Error('Hosted dispatch admission requires a repository dispatch workflow.');
}
const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
if (event.repository?.full_name !== process.env.GITHUB_REPOSITORY) throw new Error('Dispatch repository mismatch.');
const admission = issueDispatchQueueAdmission({
  envelope: unwrapRepositoryDispatchClientPayload(event.client_payload),
  secret: process.env.CODEX_DELIVERY_DISPATCH_SECRET,
  runId: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT,
});
await appendFile(process.env.GITHUB_OUTPUT, 'queue_admission=' + admission + '\n');
