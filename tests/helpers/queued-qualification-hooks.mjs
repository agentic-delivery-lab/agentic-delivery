// Test-only substitutions for host provisioning and external execution.
// Never imported by the production entry point.
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';

const nativeHost = process.env.ADL_NATIVE_QUEUED_TEST === '1';

const virtual = {
  host: 'data:text/javascript,' + encodeURIComponent('export const createHostExecution = () => undefined;'),
  delivery: 'data:text/javascript,' + encodeURIComponent('export const deliver = (...args) => globalThis.adlFixtureDeliver(...args);'),
  profile: 'data:text/javascript,' + encodeURIComponent(
    'export const resolveValidationProfile = (...args) => globalThis.adlFixtureProfile(...args);' +
    'export const validationProfileReference = p => ({id:p.id,version:p.version,contentSha256:p.contentSha256,controllerCommit:p.controllerCommit});'),
};
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/scripts/queued-operation-delivery.mjs')) {
      if (specifier === './codex-delivery.mjs') return { url:virtual.delivery, shortCircuit:true };
      if (specifier === './lib/validation-profile.mjs') return { url:virtual.profile, shortCircuit:true };
    }
    if (!nativeHost && context.parentURL?.endsWith('/scripts/lib/operation-host-admission.mjs') && specifier === './operation-host-execution.mjs')
      return { url:virtual.host, shortCircuit:true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.endsWith('/scripts/lib/operation-host-admission.mjs')) return next(url, context);
    let source = readFileSync(new URL(url), 'utf8');
    for (const [from,to] of [
      ['await readAdmission(request)', 'await globalThis.adlFixtureAdmission(request)'],
      ['await readAdmission(input)', 'await globalThis.adlFixtureAdmission(input)'],
      ['confirmHostExecutionShutdown({', 'globalThis.adlFixtureShutdown({'],
    ].slice(nativeHost ? 2 : 0)) {
      if (!source.includes(from)) throw new Error('Qualification hook no longer matches host adapter.');
      source = source.replace(from,to);
    }
    return { format:'module', source, shortCircuit:true };
  },
});
