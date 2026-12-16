import assert from 'node:assert/strict';
import test from 'node:test';
import {generateKeyPairSync} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {FIELD_CANARY_FIELDS,FIELD_CANARY_TARGETS,compileCanaryFields} from '../../scripts/lib/issue-field-canary.mjs';
import {GITHUB_APP_TOKEN_PERMISSION_PROFILES} from '../../scripts/lib/github-app.mjs';
import {runAppFieldCanaries} from '../../scripts/run-app-field-canary.mjs';
import {parseRepositoryYaml} from '../../scripts/lib/yaml.mjs';

const sourceCommit='a'.repeat(40);
const observedAt=Date.parse('2026-12-16T00:00:00Z');
const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const key=privateKey.export({type:'pkcs8',format:'pem'});
const bindings={fields:{
 lifecycle_stage:{id:'restricted-stage-id',options:{intake:'restricted-intake-id'}},
 readiness:{id:'restricted-readiness-id',options:{'not-ready':'restricted-not-ready-id'}},
}};
const fields=compileCanaryFields(bindings);
const fieldDefinitions=fields.map(field=>({id:field.fieldId,name:field.name,dataType:'SINGLE_SELECT',visibility:'ORG_ONLY',
 options:[{id:field.singleSelectOptionId,name:field.optionName}]}));
const expectedPermissions={metadata:'read',issues:'write',issue_fields:'read',issue_types:'read'};

function environment(overrides={}) {
 return {
  GITHUB_ACTIONS:'true',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_ACTOR_ID:'14937399',GITHUB_ACTOR:'sjefsharp',
  GITHUB_TRIGGERING_ACTOR:'sjefsharp',GITHUB_REPOSITORY_ID:'1358455028',GITHUB_REPOSITORY:'agentic-delivery-lab/agentic-delivery',
  GITHUB_REF:'refs/heads/main',GITHUB_SHA:sourceCommit,APP_FIELD_CANARY_SOURCE_COMMIT:sourceCommit,APP_FIELD_CANARY_EXECUTE:'true',
  GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'1',CODEX_DELIVERY_APP_ID:'5011055',
  CODEX_DELIVERY_APP_INSTALLATION_ID:'163255060',CODEX_DELIVERY_APP_PRIVATE_KEY:key,
  ISSUE_FIELD_BINDINGS_JSON:JSON.stringify(bindings),...overrides,
 };
}

function repository(target) {
 return {id:Number(target.repositoryId),full_name:target.repository,owner:{id:327861320,login:'agentic-delivery-lab'}};
}

function installation() {
 return {id:163255060,app_id:5011055,app_slug:'agentic-delivery-lab-invoker-7f3a',
  account:{id:327861320,login:'agentic-delivery-lab',type:'Organization'},target_id:327861320,
  target_type:'Organization',repository_selection:'selected',permissions:expectedPermissions,suspended_at:null};
}

function jsonResponse(data,status=200) { return new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json'}}); }

function harness({initialValues={},failFirstMutation=false,issueOverride=()=>({}),afterMutation=()=>{},onRequest=()=>{},monotonic=()=>0}={}) {
 const values=new Map(FIELD_CANARY_TARGETS.map(target=>[target.repositoryId,structuredClone(initialValues[target.repositoryId]??[])]));
 const tokens=new Map();const minted=[];const revoked=[];const mutationRequests=[];const requestOrder=[];
 let injectedMutationFailure=false;
 const fetchImpl=async(url,options)=>{
  const parsedUrl=new URL(url);const route=parsedUrl.pathname+parsedUrl.search;
  const body=options.body?JSON.parse(options.body):null;
  const bearer=options.headers?.Authorization?.replace(/^Bearer\s+/,'');
  requestOrder.push({route,method:options.method,bearer});
  const respond=response=>{if(route==='/graphql')onRequest({route,method:options.method,body});return response;};
  if(options.method==='GET'&&route==='/app/installations/163255060')return jsonResponse(installation());
  if(options.method==='GET'&&/^\/repos\/agentic-delivery-lab\/[^/]+\/installation$/.test(route))return jsonResponse(installation());
  if(options.method==='POST'&&route==='/app/installations/163255060/access_tokens') {
   assert.deepEqual(body.permissions,expectedPermissions);
   assert.equal(body.repository_ids.length,1);
   const target=FIELD_CANARY_TARGETS.find(item=>item.repositoryId===String(body.repository_ids[0]));
   assert.ok(target);
   const token=`fixture-token-${target.repositoryId}`;
   tokens.set(token,target);minted.push(target.repositoryId);
   return jsonResponse({token,expires_at:new Date(observedAt+3_600_000).toISOString(),permissions:expectedPermissions,repositories:[repository(target)]},201);
  }
  if(options.method==='GET'&&route==='/installation/repositories?per_page=2') {
   const target=tokens.get(bearer);assert.ok(target);
   return jsonResponse({total_count:1,repositories:[repository(target)]});
  }
  if(options.method==='POST'&&route==='/graphql') {
   const target=tokens.get(bearer);assert.ok(target);
   if(body.query.includes('query IssueFieldCanary')) {
    assert.deepEqual(body.variables,{owner:'agentic-delivery-lab',name:target.repository.split('/')[1],number:target.issueNumber,organization:'agentic-delivery-lab'});
    const issue={id:target.issueId,number:target.issueNumber,state:'CLOSED',issueType:null,viewerCanSetFields:true,
     issueFieldValues:{pageInfo:{hasNextPage:false},nodes:values.get(target.repositoryId).map(value=>({
      __typename:'IssueFieldSingleSelectValue',field:{id:value.fieldId},optionId:value.optionId,
     }))},...issueOverride(target)};
    return respond(jsonResponse({data:{repository:{databaseId:Number(target.repositoryId),nameWithOwner:target.repository,issue},
     organization:{databaseId:327861320,issueFields:{pageInfo:{hasNextPage:false},nodes:fieldDefinitions}}}}));
   }
   assert.match(body.query,/mutation SetIssueFields/);
   const inputs=body.variables.input.issueFields;
   assert.match(body.variables.input.clientMutationId,/^issue60-123-1-\d+-\d+$/);
   mutationRequests.push({repositoryId:target.repositoryId,clientMutationId:body.variables.input.clientMutationId,inputs:structuredClone(inputs)});
   const current=values.get(target.repositoryId);
   for(const input of inputs) {
    const index=current.findIndex(value=>value.fieldId===input.fieldId);
    if(input.delete) { if(index>=0)current.splice(index,1); }
    else {
     const next={fieldId:input.fieldId,optionId:input.singleSelectOptionId};
     if(index>=0)current[index]=next;else current.push(next);
    }
   }
   afterMutation(target,current);
   if(failFirstMutation&&!injectedMutationFailure) { injectedMutationFailure=true;return respond(jsonResponse({message:'temporary failure'},503)); }
   return respond(jsonResponse({data:{setIssueFieldValue:{issue:{id:target.issueId,issueFieldValues:{nodes:[]}}}}}));
  }
  if(options.method==='DELETE'&&route==='/installation/token') { revoked.push(bearer);return new Response(null,{status:204}); }
  throw new Error(`Unexpected request ${options.method} ${route}`);
 };
 const run=options=>runAppFieldCanaries({env:environment(options?.env),fetchImpl,now:()=>observedAt,monotonic,
  getSourceCommit:async()=>options?.sourceCommit??sourceCommit,isWorkingTreeClean:()=>options?.clean??true});
 return {run,values,tokens,minted,revoked,mutationRequests,requestOrder};
}

test('the App profile is issue-write plus metadata read and organization metadata read only',()=>{
 assert.deepEqual(GITHUB_APP_TOKEN_PERMISSION_PROFILES.issueFieldCanary,{repositoryPermissions:{issues:'write',metadata:'read'},organizationPermissions:{issue_fields:'read',issue_types:'read'}});
});

test('the confirmed App canary scopes, verifies, restores and revokes each repository token before proceeding',async()=>{
 const io=harness();
 const report=await io.run();
 assert.equal(report.status,'observed',JSON.stringify(report));
 assert.equal(report.repositoryMutationsRequested,true);
 assert.equal(report.runtimeAdmissionAuthorized,false);
 assert.equal(report.fieldCanariesVerified,true);
 assert.equal(report.installationTokenCleanupConfirmed,true);
 assert.deepEqual(io.minted,FIELD_CANARY_TARGETS.map(target=>target.repositoryId));
 assert.equal(io.revoked.length,2);
 assert.equal(io.mutationRequests.length,FIELD_CANARY_TARGETS.length*4);
 assert.equal(new Set(io.mutationRequests.map(request=>request.clientMutationId)).size,io.mutationRequests.length);
 assert.ok([...io.values.values()].every(value=>value.length===0));
 assert.ok(report.results.every(row=>row.status==='verified'&&row.restorationVerified&&row.installationTokenRevoked));
 const mintIndices=io.requestOrder.flatMap((request,index)=>request.route==='/app/installations/163255060/access_tokens'&&request.method==='POST'?[index]:[]);
 const revokeIndices=io.requestOrder.flatMap((request,index)=>request.route==='/installation/token'&&request.method==='DELETE'?[index]:[]);
 assert.equal(mintIndices.length,2);
 assert.equal(revokeIndices.length,2);
 assert.ok(mintIndices[0]<revokeIndices[0]&&revokeIndices[0]<mintIndices[1]&&mintIndices[1]<revokeIndices[1]);
 const rendered=JSON.stringify(report);
 assert.doesNotMatch(rendered,/restricted-stage-id|restricted-intake-id|restricted-readiness-id|restricted-not-ready-id/);
});

test('a nonempty initial snapshot holds the run, revokes its token and prevents the second repository token',async()=>{
 const first=FIELD_CANARY_TARGETS[0];
 const io=harness({initialValues:{[first.repositoryId]:[{fieldId:'unrelated',optionId:'prior'}]}});
 const report=await io.run();
 assert.equal(report.status,'held');
 assert.equal(report.fieldCanariesVerified,false);
 assert.deepEqual(io.minted,[first.repositoryId]);
 assert.equal(io.revoked.length,1);
 assert.equal(io.mutationRequests.length,0);
 assert.equal(report.results[0].reason,'canary-baseline-not-empty');
});

test('missing issue-field write capability holds before any canary mutation',async()=>{
 const first=FIELD_CANARY_TARGETS[0];
 const io=harness({issueOverride:()=>({viewerCanSetFields:false})});
 const report=await io.run();
 assert.equal(report.status,'held');
 assert.deepEqual(io.minted,[first.repositoryId]);
 assert.equal(io.revoked.length,1);
 assert.equal(io.mutationRequests.length,0);
 assert.equal(report.results[0].reason,'canary-target-write-gate-mismatch');
});

test('a lost write response is reconciled, restored and reported held without issuing the next token',async()=>{
 const first=FIELD_CANARY_TARGETS[0];
 const io=harness({failFirstMutation:true});
 const report=await io.run();
 assert.equal(report.status,'held');
 assert.deepEqual(io.minted,[first.repositoryId]);
 assert.equal(io.revoked.length,1);
 assert.ok(io.values.get(first.repositoryId).length===0);
 assert.equal(io.mutationRequests.length,2,'one uncertain write and one verified compensation');
 assert.equal(report.results[0].restorationVerified,true);
 assert.equal(report.results[0].status,'unverified');
});

test('the work deadline preserves a separate bounded window for final restoration and readback',async()=>{
 const first=FIELD_CANARY_TARGETS[0];let elapsed=0;let testWriteSeen=false;
 const onRequest=({route,method,body})=>{
  if(route!=='/graphql')return;
  if(method==='POST'&&body?.query.includes('mutation SetIssueFields')) {
   if(!testWriteSeen) {testWriteSeen=true;elapsed=180_000;}
   else elapsed+=11_000;
  } else if(testWriteSeen) elapsed+=11_000;
 };
 const io=harness({monotonic:()=>elapsed,onRequest});
 const report=await io.run();
 assert.equal(report.status,'held');
 assert.deepEqual(io.minted,[first.repositoryId],'the exhausted work window must prevent the next repository token');
 assert.equal(io.revoked.length,1);
 assert.equal(io.mutationRequests.length,2,'one test write plus one final restoration write');
 assert.deepEqual(io.values.get(first.repositoryId),[]);
 assert.equal(elapsed,224_000,'four 11-second recovery/readback requests fit before the 270-second total deadline');
 assert.equal(report.results[0].status,'unverified');
 assert.equal(report.results[0].restorationVerified,true);
 assert.equal(report.results[0].installationTokenRevoked,true);
});

test('an issue reopened after the test write is read and restored, then the run holds',async()=>{
 const first=FIELD_CANARY_TARGETS[0];let reopened=false;
 const io=harness({afterMutation:()=>{reopened=true;},issueOverride:()=>reopened?{state:'OPEN'}:{}});
 const report=await io.run();
 assert.equal(report.status,'held');
 assert.deepEqual(io.minted,[first.repositoryId]);
 assert.equal(io.revoked.length,1);
 assert.equal(io.mutationRequests.length,2);
 assert.equal(report.results[0].restorationVerified,true);
 assert.ok(io.values.get(first.repositoryId).length===0);
});

test('owner, dispatch, exact-main and explicit-execution gates run before API access',async()=>{
 for(const env of [
  {GITHUB_ACTOR_ID:'1'},
  {GITHUB_EVENT_NAME:'issues'},
  {GITHUB_TRIGGERING_ACTOR:'another-user'},
  {GITHUB_REF:'refs/heads/feature'},
  {APP_FIELD_CANARY_EXECUTE:'false'},
 ]) {
  const io=harness();
  await assert.rejects(io.run({env}),/owner-only trusted main workflow/);
  assert.equal(io.requestOrder.length,0);
 }
 const io=harness();
 await assert.rejects(io.run({env:{GITHUB_SHA:'b'.repeat(40),APP_FIELD_CANARY_SOURCE_COMMIT:'b'.repeat(40)}}),/exact clean main commit/);
 assert.equal(io.requestOrder.length,0);
 const next=harness();
 await assert.rejects(next.run({sourceCommit:'c'.repeat(40)}),/exact clean main commit/);
 assert.equal(next.requestOrder.length,0);
});

test('the workflow is manual, owner-gated and limited to read-only Actions token permissions',async()=>{
 const workflow=parseRepositoryYaml(await readFile(new URL('../../.github/workflows/github-app-issue-field-canary.yml',import.meta.url),'utf8'));
 assert.deepEqual(Object.keys(workflow.on),['workflow_dispatch']);
 assert.equal(workflow.on.workflow_dispatch.inputs.execute.default,false);
 assert.deepEqual(workflow.permissions,{contents:'read'});
 assert.equal(workflow.concurrency['cancel-in-progress'],false);
 const job=workflow.jobs.canary;
 assert.match(job.if,/inputs\.execute == true/);
 assert.match(job.if,/github\.actor_id == '14937399'/);
 assert.match(job.if,/github\.ref == 'refs\/heads\/main'/);
 const step=job.steps.find(candidate=>candidate.run==='node scripts/run-app-field-canary.mjs');
 assert.ok(step);
 assert.equal(step.env.APP_FIELD_CANARY_EXECUTE,'${{ inputs.execute }}');
 assert.equal(step.env.CODEX_DELIVERY_APP_PRIVATE_KEY,'${{ secrets.CODEX_DELIVERY_APP_PRIVATE_KEY }}');
 assert.equal(step.env.ISSUE_FIELD_BINDINGS_JSON,'${{ secrets.ISSUE_FIELD_BINDINGS_JSON }}');
});

test('the target contract remains exactly the two approved repository identities and fields',()=>{
 assert.deepEqual(FIELD_CANARY_TARGETS.map(({repository,issueNumber})=>[repository,issueNumber]),[
  ['agentic-delivery-lab/agentic-delivery',62],['agentic-delivery-lab/.github',11],
 ]);
 assert.deepEqual(FIELD_CANARY_FIELDS.map(({key,name})=>[key,name]),[
  ['lifecycle_stage','Lifecycle Stage'],['readiness','Delivery Readiness'],
 ]);
});
