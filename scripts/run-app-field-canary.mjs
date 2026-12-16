// agentic-primitive: {"id":"owner-app-issue-field-canary","kind":"script","enforcement":"deterministic","adrs":["ADR-0012","ADR-0018","ADR-0019"],"domains":["agentic-delivery-control-plane"]}
import {execFileSync} from 'node:child_process';
import {performance} from 'node:perf_hooks';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import actorCatalog from '../config/agent-actors.json' with {type:'json'};
import appContract from '../config/github-app-contract.json' with {type:'json'};
import {createGithubAppJwt,GithubAppTokenProvider,GITHUB_APP_TOKEN_PERMISSION_PROFILES} from './lib/github-app.mjs';
import {githubGraphqlApi,SET_ISSUE_FIELDS_MUTATION} from './lib/issue-field-api.mjs';
import {compileCanaryFields,FIELD_CANARY_TARGETS,ISSUE_FIELD_CANARY_QUERY,mapCanaryIssueFieldValues,runIssueFieldCanary} from './lib/issue-field-canary.mjs';

const root=path.resolve(import.meta.dirname,'..');
const organization='agentic-delivery-lab';
const organizationId=327861320;
const operatorId='14937399';
const appId=5011055;
const installationId=163255060;
const appSlug=actorCatalog.bot_login.replace(/\[bot\]$/,'');
const permissionProfile=GITHUB_APP_TOKEN_PERMISSION_PROFILES.issueFieldCanary;
const allowanceMs=270_000;
const compensationReserveMs=90_000;

function hold(code) { return Object.assign(new Error(code),{code}); }

function validateOwnerEnvironment(env) {
 if(env.GITHUB_ACTIONS!=='true'||env.GITHUB_EVENT_NAME!=='workflow_dispatch'||env.GITHUB_ACTOR_ID!==operatorId
  ||env.GITHUB_REPOSITORY_ID!=='1358455028'||env.GITHUB_REPOSITORY!==appContract.controller?.repository
  ||typeof env.GITHUB_ACTOR!=='string'||!env.GITHUB_ACTOR||env.GITHUB_TRIGGERING_ACTOR!==env.GITHUB_ACTOR
  ||env.GITHUB_REF!=='refs/heads/main'||!/^[0-9a-f]{40}$/.test(env.GITHUB_SHA??'')
  ||env.APP_FIELD_CANARY_SOURCE_COMMIT!==env.GITHUB_SHA||env.APP_FIELD_CANARY_EXECUTE!=='true'
  ||!/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID??'')||!/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ATTEMPT??'')) {
  throw new Error('App field canary requires the owner-only trusted main workflow.');
 }
}

function validateInstallation(value) {
 const permissions=value?.permissions;
 if(value?.id!==installationId||value.app_id!==appId||value.app_slug!==appSlug
  ||value.account?.id!==organizationId||value.account?.login?.toLowerCase()!==organization||value.account?.type!=='Organization'
  ||value.target_id!==organizationId||value.target_type!=='Organization'
  ||!['all','selected'].includes(value.repository_selection)||value.suspended_at!==null
  ||!permissions||typeof permissions!=='object'||Array.isArray(permissions)
  ||permissions.metadata!=='read'||permissions.issues!=='write'||permissions.issue_fields!=='read'||permissions.issue_types!=='read'
  ||Object.keys(permissions).length>64
  ||Object.entries(permissions).some(([key,level])=>! /^[a-z_]{1,64}$/.test(key)||!['read','write','admin'].includes(level))) {
  throw hold('unexpected-app-installation-or-permission');
 }
 return {id:value.id,appId:value.app_id,installationId:value.id,organizationId:value.account.id,repositorySelection:value.repository_selection};
}

function assertRepository(value,target) {
 if(value?.id!==Number(target.repositoryId)||typeof value.full_name!=='string'||value.full_name.toLowerCase()!==target.repository.toLowerCase()
  ||value.owner?.id!==organizationId||value.owner.login?.toLowerCase()!==organization)throw hold('canary-repository-identity-mismatch');
}

function assertToken(value,target,now) {
 const expiry=Date.parse(value?.expires_at);
 const expected=permissionProfile.repositoryPermissions;
 const expectedPermissions={...expected,...permissionProfile.organizationPermissions};
 if(typeof value?.token!=='string'||!value.token||!Number.isFinite(expiry)||expiry<=now()
  ||!value.permissions||Object.keys(value.permissions).length!==Object.keys(expectedPermissions).length
  ||Object.entries(expectedPermissions).some(([key,level])=>value.permissions[key]!==level))throw hold('unexpected-app-token-metadata');
 if(value.repositories!==undefined) {
  if(!Array.isArray(value.repositories)||value.repositories.length!==1)throw hold('unexpected-app-token-repository-scope');
  assertRepository(value.repositories[0],target);
 }
}

async function boundedResponse(response) {
 if(!response.ok)await response.body?.cancel().catch(()=>{});
 return {
  ok:response.ok,status:response.status,
  async json() {
   const chunks=[];let bytes=0;let complete=false;const reader=response.body?.getReader();
   if(!reader)throw hold('missing-github-response-body');
   try {
    while(true) {
     const {done,value}=await reader.read();if(done){complete=true;break;}
     bytes+=value.byteLength;if(bytes>1_048_576)throw hold('oversized-github-response');chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
   } finally {if(!complete)await reader.cancel().catch(()=>{});reader.releaseLock();}
  },
 };
}

function safeReason(error) {
 if(typeof error?.code==='string'&&/^[a-z0-9-]{1,80}$/.test(error.code))return error.code;
 if(error?.graphqlErrors?.some(entry=>entry?.type==='FORBIDDEN'))return 'canary-graphql-access-denied';
 if(Number.isInteger(error?.status)&&error.status>=100&&error.status<=599)return `github-http-${error.status}`;
 return 'app-canary-request-unavailable';
}

function parseBindings(raw) {
 try {
  const bindings=JSON.parse(raw);const fields=compileCanaryFields(bindings);
  for(const field of fields) {
   const binding=Object.values(bindings.fields).find(value=>value.id===field.fieldId);
   const optionIds=Object.values(binding.options);
   if(new Set(optionIds).size!==optionIds.length||optionIds.some(id=>typeof id!=='string'||!id))throw new Error();
  }
  return bindings;
 } catch { throw new Error('Protected canary bindings are missing or invalid.'); }
}

export async function runAppFieldCanaries({env=process.env,fetchImpl=fetch,now=()=>Date.now(),monotonic=()=>performance.now(),
 getSourceCommit=()=>execFileSync('git',['-C',root,'rev-parse','HEAD'],{encoding:'utf8',timeout:5_000}).trim(),
 isWorkingTreeClean=()=>execFileSync('git',['-C',root,'status','--porcelain','--untracked-files=all'],{encoding:'utf8',timeout:5_000}).trim()===''}={}) {
 validateOwnerEnvironment(env); // Before reading the App key or making any request.
 const started=monotonic();
 let compensationMode=false;
 const sourceCommit=await getSourceCommit();
 if(sourceCommit!==env.GITHUB_SHA||!isWorkingTreeClean())throw new Error('App field canary source must be the exact clean main commit.');
 if(env.CODEX_DELIVERY_APP_ID!==String(appId)||env.CODEX_DELIVERY_APP_INSTALLATION_ID!==String(installationId)
  ||appContract.organization?.id!==String(organizationId)||appContract.organization?.login!==organization) {
  throw new Error('App field canary configuration does not match the reviewed scope.');
 }
 const privateKey=env.CODEX_DELIVERY_APP_PRIVATE_KEY;
 if(typeof privateKey!=='string'||!privateKey)throw new Error('App field canary credentials are unavailable.');
 const bindings=parseBindings(env.ISSUE_FIELD_BINDINGS_JSON);
 const remaining=()=>Math.max(0,Math.floor(Math.min(15_000,
  (compensationMode?allowanceMs:allowanceMs-compensationReserveMs)-(monotonic()-started))));
 const guardedFetch=async(url,options)=>boundedResponse(await fetchImpl(url,{...options,redirect:'error'}));
 const providerFor=repository=>new GithubAppTokenProvider({repository,appId,privateKey,installationId,fetchImpl:guardedFetch,now,requestTimeoutMs:remaining});
 const report={
  schemaVersion:1,evidenceClass:'live-app-issue-field-canary',observedAt:new Date(now()).toISOString(),
  source:{issue:60,repository:appContract.controller.repository,repositoryId:1358455028,commit:sourceCommit,
   actorId:env.GITHUB_ACTOR_ID,triggeringActor:env.GITHUB_TRIGGERING_ACTOR,runId:env.GITHUB_RUN_ID,runAttempt:env.GITHUB_RUN_ATTEMPT},
  status:'held',installation:null,repositoryMutationsRequested:false,runtimeAdmissionAuthorized:false,
  installationTokenCleanupConfirmed:true,fieldCanariesVerified:false,
  mutationPrincipal:{type:'github-app',appId,installationId,login:actorCatalog.bot_login},
  tokenScope:{repositoryPermissions:permissionProfile.repositoryPermissions,organizationPermissions:permissionProfile.organizationPermissions},
  results:FIELD_CANARY_TARGETS.map(target=>({repositoryId:target.repositoryId,repository:target.repository,issueNumber:target.issueNumber,
   status:'not-attempted',installationTokenRevoked:null,mutationsRequested:false,restorationVerified:false,phases:[]})),
 };
 let jwt;
 const guardedDeadline=()=>{if(remaining()<1)throw hold('app-canary-time-budget-exhausted');};
 try {
  guardedDeadline();
  jwt=createGithubAppJwt({appId,privateKey,now:now()});
  report.installation=validateInstallation(await providerFor(FIELD_CANARY_TARGETS[0].repository).request(`/app/installations/${installationId}`,'GET',jwt));
 } catch(error) {report.reason=safeReason(error);return report;}

 for(const [index,target] of FIELD_CANARY_TARGETS.entries()) {
  const row=report.results[index];const provider=providerFor(target.repository);const phases=[];
  let fatal=false;let targetMutationRequests=0;
  try {
   guardedDeadline();
   const installation=validateInstallation(await provider.request(`/repos/${target.repository}/installation`,'GET',jwt));
   if(installation.repositorySelection!==report.installation.repositorySelection)throw hold('app-installation-changed-during-canary');
   const issued=await provider.request(`/app/installations/${installationId}/access_tokens`,'POST',jwt,{
    repository_ids:[Number(target.repositoryId)],permissions:{...permissionProfile.repositoryPermissions,...permissionProfile.organizationPermissions},
   });
   assertToken(issued,target,now);
   const scope=await provider.request('/installation/repositories?per_page=2','GET',issued.token);
   if(scope?.total_count!==1||!Array.isArray(scope.repositories)||scope.repositories.length!==1)throw hold('app-token-repository-scope-mismatch');
   assertRepository(scope.repositories[0],target);
   const graphql=githubGraphqlApi({token:issued.token,fetchImpl:guardedFetch,requestTimeoutMs:remaining});
   let mutationRequested=false;let mutationOrdinal=0;
   const read=async()=>{
    guardedDeadline();
    const data=await graphql(ISSUE_FIELD_CANARY_QUERY,{owner:organization,name:target.repository.split('/')[1],number:target.issueNumber,organization});
    const repo=data?.repository;const issue=repo?.issue;const org=data?.organization;const fields=org?.issueFields;
    if(String(repo?.databaseId)!==target.repositoryId||repo?.nameWithOwner!==target.repository||issue?.id!==target.issueId
     ||issue?.number!==target.issueNumber||String(org?.databaseId)!==String(organizationId))throw hold('canary-target-identity-mismatch');
    if(fields?.pageInfo?.hasNextPage!==false)throw hold('incomplete-canary-field-catalog');
    const fieldValues=mapCanaryIssueFieldValues(issue.issueFieldValues);
    if(!mutationRequested&&fieldValues.length!==0)throw hold('canary-baseline-not-empty');
    return {repository:repo.nameWithOwner,repositoryId:String(repo.databaseId),issueNumber:issue.number,issueId:issue.id,
     fieldDefinitions:fields.nodes,fieldValues,
     targetEligible:issue.state==='CLOSED'&&issue.issueType===null,
     valueCanWrite:issue.viewerCanSetFields===true};
   };
   const write=async issueFields=>{
    guardedDeadline();mutationRequested=true;targetMutationRequests++;report.repositoryMutationsRequested=true;
    return graphql(SET_ISSUE_FIELDS_MUTATION,{input:{issueId:target.issueId,issueFields,
     clientMutationId:`issue60-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}-${target.issueNumber}-${++mutationOrdinal}`}});
   };
   const saveEvidence=async event=>{
    const phase={phase:event.phase};
    for(const key of ['originalHash','writtenHash','clearedHash','restoredHash'])if(typeof event[key]==='string')phase[`${key}Sha256`]=event[key];
    if(Array.isArray(event.originalValues))phase.originalFieldCount=event.originalValues.length;
    if(Array.isArray(event.restore))phase.restorationFieldCount=event.restore.length;
    if(typeof event.testSucceeded==='boolean')phase.testSucceeded=event.testSucceeded;
    phases.push(phase);
   };
   const preflight=await read();
   if(preflight.targetEligible!==true||preflight.valueCanWrite!==true)throw hold('canary-target-write-gate-mismatch');
   if(preflight.fieldValues.length!==0)throw hold('canary-baseline-not-empty');
   const result=await runIssueFieldCanary({target,read,write,saveEvidence,actorId:env.GITHUB_ACTOR_ID,bindings,apply:true,
    verifyExistingOptions:true,isTargetEligible:value=>value?.targetEligible===true,valueCanWrite:value=>value?.valueCanWrite===true,
    onCompensationStart:()=>{compensationMode=true;}});
   const prepared=phases.find(phase=>phase.phase==='prepared');
   const restored=phases.findLast(phase=>phase.phase==='restored');
   if(!prepared||prepared.originalFieldCount!==0||!restored||restored.restoredHashSha256!==prepared.originalHashSha256
    ||result.restored!==true||result.existingOptionsRestored!==true)throw hold('canary-complete-readback-mismatch');
   row.status='verified';row.mutationsRequested=result.mutationsRequested;row.restorationVerified=true;
   row.initialSnapshotSha256=result.originalHash;row.finalReadbackSha256=result.restoredHash;row.originalFieldCount=0;
   row.existingOptionsRestored=true;row.writeRequests=targetMutationRequests;
  } catch(error) {
   row.status='unverified';row.reason=safeReason(error);row.mutationsRequested=targetMutationRequests>0;
   const prepared=phases.find(phase=>phase.phase==='prepared');
   const restored=phases.findLast(phase=>phase.phase==='restored');
   if(prepared) {row.initialSnapshotSha256=prepared.originalHashSha256??null;row.originalFieldCount=prepared.originalFieldCount??null;}
   if(restored) {row.finalReadbackSha256=restored.restoredHashSha256??null;row.restorationVerified=!!prepared&&restored.restoredHashSha256===prepared.originalHashSha256;}
   fatal=true;
  } finally {
   const revoked=await provider.revoke();row.installationTokenRevoked=revoked;
   if(!revoked) {
    report.installationTokenCleanupConfirmed=false;row.status='unverified';row.reason??='installation-token-cleanup-unconfirmed';fatal=true;
   }
   compensationMode=false;
   row.phases=phases;
  }
  if(fatal)break; // Never mint for the next canary after uncertainty or a failed write.
 }
 const verified=report.results.every(row=>row.status==='verified'&&row.installationTokenRevoked===true&&row.restorationVerified);
 report.fieldCanariesVerified=verified&&report.installationTokenCleanupConfirmed;
 report.status=report.fieldCanariesVerified?'observed':'held';
 return report;
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
 try {
  const report=await runAppFieldCanaries();
  process.stdout.write(`${JSON.stringify(report)}\n`);
  if(report.status!=='observed')process.exitCode=1;
 } catch {
  process.stderr.write('App field canary held before verified completion. Check the sanitized Actions report; do not retry an uncertain restoration.\n');
  process.exitCode=1;
 }
}
