import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';

import { githubAppTokenPermissions, GithubAppTokenProvider } from '../../scripts/lib/github-app.mjs';

test('supervised issuance records even a malformed response before validation and never mints twice', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const events = [];
  const provider = new GithubAppTokenProvider({
    repository: 'owner/repo', appId: '123', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    installationId: '456',
    onIssuedToken: async token => { events.push(['record', token]); },
    fetchImpl: async (url, options) => {
      events.push([options.method]);
      return new Response(JSON.stringify({ token: 'ghs_' + 'a'.repeat(36), expires_at: 'invalid' }), { status: 201 });
    },
  });
  await assert.rejects(provider.token({ repositoryIds: ['123'] }), /valid installation token and expiry/);
  await assert.rejects(provider.token({ repositoryIds: ['123'] }), /already consumed/);
  assert.deepEqual(events, [['POST'], ['record', 'ghs_' + 'a'.repeat(36)]]);
});

test('a failed token journal cannot cause another supervised issuance', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let requests = 0;
  const provider = new GithubAppTokenProvider({
    repository: 'owner/repo', appId: '123', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    installationId: '456', onIssuedToken: async () => { throw new Error('journal unavailable'); },
    fetchImpl: async () => {
      requests++;
      return new Response(JSON.stringify({ token: 'ghs_' + 'b'.repeat(36), expires_at: '2099-01-01T00:00:00Z' }), { status: 201 });
    },
  });
  await assert.rejects(provider.token({ repositoryIds: ['123'] }), /journal unavailable/);
  await assert.rejects(provider.token({ repositoryIds: ['123'] }), /already consumed/);
  assert.equal(requests, 1);
});

test('GitHub App provider mints scoped installation tokens and refreshes near expiry', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let requests = 0;
  let now = Date.parse('2026-09-10T12:00:00Z');
  const fetchImpl = async (url, options) => {
    requests += 1;
    assert.match(options.headers.Authorization, /^Bearer /);
    if (url.endsWith('/access_tokens')) {
      const body = JSON.parse(options.body);
      assert.deepEqual(body.permissions, { contents: 'write', issues: 'write' });
      return new Response(JSON.stringify({ token: `installation-${requests}`, expires_at: new Date(now + 3_600_000).toISOString() }), { status: 201 });
    }
    throw new Error(`unexpected App route: ${url}`);
  };
  const provider = new GithubAppTokenProvider({
    repository: 'owner/repo', appId: '123', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), installationId: '456',
    permissions: { contents: 'write', issues: 'write' }, fetchImpl, now: () => now,
  });
  assert.equal(await provider.token({ allowInstallationWide: true }), 'installation-1');
  assert.equal(await provider.token({ allowInstallationWide: true }), 'installation-1');
  now += 3_550_000;
  assert.equal(await provider.token({ allowInstallationWide: true }), 'installation-2');
  assert.equal(requests, 2);
});

test('GitHub App provider rejects an unscoped token unless a test opts in explicitly', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const provider = new GithubAppTokenProvider({
    repository: 'owner/repo', appId: '123', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    installationId: '456', fetchImpl: async () => { throw new Error('unscoped token must fail before API access'); },
  });
  await assert.rejects(provider.token(), /repository-scoped installation token/);
});

test('GitHub App provider can narrow an installation token to repository IDs', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let requestBody;
  const provider = new GithubAppTokenProvider({
    repository: 'agentic-delivery-lab/agentic-delivery',
    appId: '123',
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    installationId: '456',
    permissions: { metadata: 'read' },
    fetchImpl: async (url, options) => {
      requestBody = JSON.parse(options.body);
      return new Response(JSON.stringify({ token: 'scoped', expires_at: '2026-09-10T13:00:00Z' }), { status: 201 });
    },
    now: () => Date.parse('2026-09-10T12:00:00Z'),
  });

  assert.equal(await provider.token({ repositoryIds: ['777777777'] }), 'scoped');
  assert.deepEqual(requestBody.repository_ids, ['777777777']);
});

test('GitHub App provider applies the active intake profile with the origin repository restriction', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const permissions = githubAppTokenPermissions('activeIntake');
  let requestBody;
  const provider = new GithubAppTokenProvider({
    repository: 'agentic-delivery-lab/agentic-delivery',
    appId: '123',
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    installationId: '456',
    permissions,
    fetchImpl: async (url, options) => {
      requestBody = JSON.parse(options.body);
      return new Response(JSON.stringify({ token: 'origin-scoped', expires_at: '2026-09-10T13:00:00Z' }), { status: 201 });
    },
    now: () => Date.parse('2026-09-10T12:00:00Z'),
  });

  assert.equal(await provider.token({ repositoryIds: ['777777777'] }), 'origin-scoped');
  assert.deepEqual(requestBody, { permissions, repository_ids: ['777777777'] });
});

test('revocation reports partial failure while still attempting every issued token', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const attempted = [];
  const provider = new GithubAppTokenProvider({ repository: 'owner/repo', appId: '123', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (_url, options) => {
      attempted.push(options.headers.Authorization);
      return new Response(null, { status: attempted.length === 1 ? 503 : 204 });
    },
  });
  provider.cachedTokens.set('first', { value: 'first-token' });
  provider.cachedTokens.set('second', { value: 'second-token' });
  assert.equal(await provider.revoke(), false);
  assert.equal(attempted.length, 2);
  assert.equal(provider.cachedTokens.size, 0);
  assert.equal(await provider.revoke(), false, 'a later empty call cannot erase an unconfirmed revocation');
});


test('revocation includes a near-expiry token replaced by refresh', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let now = 100000; let minted = 0; const revoked = [];
  const provider = new GithubAppTokenProvider({ repository: 'owner/repo', appId: '123', installationId: '456',
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), now: () => now,
    fetchImpl: async (url, options) => {
      if (url.endsWith('/access_tokens')) return new Response(JSON.stringify({ token: `token-${++minted}`, expires_at: new Date(now + 120000).toISOString() }), { status: 201 });
      revoked.push(options.headers.Authorization); return new Response(null, { status: 204 });
    },
  });
  await provider.token({ repositoryIds: ['101'] }); now += 70000;
  await provider.token({ repositoryIds: ['101'] });
  assert.equal(await provider.revoke(), true);
  assert.deepEqual(revoked, ['Bearer token-1', 'Bearer token-2']);
});

test('token minting uses the operation deadline while cleanup has its own bounded timeout', async()=>{
  const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});let mintAborted=false,cleanupLive=false;
  const provider=new GithubAppTokenProvider({repository:'owner/repo',appId:'123',installationId:'456',privateKey:privateKey.export({type:'pkcs8',format:'pem'}),requestTimeoutMs:()=>1,
    fetchImpl:async(url,options)=>{
      await new Promise(resolve=>setTimeout(resolve,10));
      if(url.endsWith('/access_tokens')){mintAborted=options.signal.aborted;return new Response(JSON.stringify({token:'fixture-deadline-token',expires_at:'2099-01-01T00:00:00Z'}),{status:201});}
      cleanupLive=!options.signal.aborted;return new Response(null,{status:204});
    }});
  await provider.token({repositoryIds:['101']});assert.equal(mintAborted,true);
  assert.equal(await provider.revoke(),true);assert.equal(cleanupLive,true);
});

test('an uncertain token-mint response cannot be called confirmed cleanup or trigger another mint',async()=>{
  const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});let calls=0;
  const provider=new GithubAppTokenProvider({repository:'owner/repo',appId:'123',installationId:'456',privateKey:privateKey.export({type:'pkcs8',format:'pem'}),
    fetchImpl:async()=>{calls++;throw new Error('fixture response lost');}});
  await assert.rejects(()=>provider.token({repositoryIds:['101']}),/response lost/);
  assert.equal(await provider.revoke(),false);
  await assert.rejects(()=>provider.token({repositoryIds:['101']}),/uncertain/);assert.equal(calls,1);
});

test('a returned token with invalid expiry is still retained for revocation',async()=>{
  const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});const revoked=[];
  const provider=new GithubAppTokenProvider({repository:'owner/repo',appId:'123',installationId:'456',privateKey:privateKey.export({type:'pkcs8',format:'pem'}),
    fetchImpl:async(url,options)=>{
      if(url.endsWith('/access_tokens'))return new Response(JSON.stringify({token:'fixture-malformed-token'}),{status:201});
      revoked.push(options.headers.Authorization);return new Response(null,{status:204});
    }});
  await assert.rejects(()=>provider.token({repositoryIds:['101']}),/valid installation token/);
  assert.equal(await provider.revoke(),true);assert.deepEqual(revoked,['Bearer fixture-malformed-token']);
});
