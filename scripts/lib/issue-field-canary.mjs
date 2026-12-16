// agentic-primitive: {"id":"operator-issue-field-canary","kind":"script","enforcement":"deterministic","adrs":["ADR-0012","ADR-0018","ADR-0019"],"domains":["agentic-delivery-governance","agentic-delivery-control-plane"]}
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
const manifest=JSON.parse(readFileSync(new URL('../../config/operator-field-canaries.json',import.meta.url),'utf8'));
if(manifest.schemaVersion!==1 || !Array.isArray(manifest.targets) || manifest.targets.length!==2 || !Array.isArray(manifest.fields) || manifest.fields.length!==2)throw new Error('Unsupported operator canary manifest.');
export const FIELD_CANARY_TARGETS=Object.freeze(manifest.targets.map(Object.freeze));
export const FIELD_CANARY_FIELDS=Object.freeze(manifest.fields.map(Object.freeze));
export const ISSUE_FIELD_CANARY_QUERY=`
query IssueFieldCanary($owner:String!,$name:String!,$number:Int!,$organization:String!) {
 repository(owner:$owner,name:$name) { databaseId nameWithOwner issue(number:$number) {
  id number state issueType { id } viewerCanSetFields
  issueFieldValues(first:100) { pageInfo { hasNextPage } nodes {
   __typename
   ... on IssueFieldSingleSelectValue { optionId field { ... on Node { id } } }
   ... on IssueFieldTextValue { textValue: value field { ... on Node { id } } }
   ... on IssueFieldNumberValue { numberValue: value field { ... on Node { id } } }
   ... on IssueFieldDateValue { dateValue: value field { ... on Node { id } } }
   ... on IssueFieldMultiSelectValue { options { id } field { ... on Node { id } } }
  } }
 } }
 organization(login:$organization) { databaseId issueFields(first:100) { pageInfo { hasNextPage } nodes {
  ... on Node { id } ... on IssueFieldCommon { name dataType visibility }
  ... on IssueFieldSingleSelect { options { id name } }
 } } }
}`;
export function mapCanaryIssueFieldValues(connection) {
 if(connection?.pageInfo?.hasNextPage!==false || !Array.isArray(connection.nodes))throw new Error('Canary issue field values are missing or truncated.');
 return connection.nodes.map(value=>{
  const fieldId=value?.field?.id;
  if(typeof fieldId!=='string'||!fieldId)throw new Error('Canary issue field identity is missing.');
  switch(value.__typename) {
   case 'IssueFieldSingleSelectValue':
    if(typeof value.optionId!=='string'||!value.optionId)throw new Error('Canary single-select value is incomplete.');
    return {fieldId,optionId:value.optionId};
   case 'IssueFieldTextValue':
    if(typeof value.textValue!=='string')throw new Error('Canary text value is incomplete.');
    return {fieldId,valueType:'text',value:value.textValue};
   case 'IssueFieldNumberValue':
    if(typeof value.numberValue!=='number'||!Number.isFinite(value.numberValue))throw new Error('Canary number value is incomplete.');
    return {fieldId,valueType:'number',value:value.numberValue};
   case 'IssueFieldDateValue':
    if(typeof value.dateValue!=='string'||!value.dateValue)throw new Error('Canary date value is incomplete.');
    return {fieldId,valueType:'date',value:value.dateValue};
   case 'IssueFieldMultiSelectValue': {
    if(!Array.isArray(value.options))throw new Error('Canary multi-select value is incomplete.');
    const optionIds=value.options.map(option=>option?.id);
    if(optionIds.some(id=>typeof id!=='string'||!id)||new Set(optionIds).size!==optionIds.length)throw new Error('Canary multi-select option identity is invalid.');
    return {fieldId,valueType:'multi-select',optionIds:optionIds.sort()};
   }
   default: throw new Error('Canary issue field value type is unsupported.');
  }
 }).sort((a,b)=>a.fieldId.localeCompare(b.fieldId,'en'));
}
export function compileCanaryFields(bindings) {
  return FIELD_CANARY_FIELDS.map(definition=>{
    const binding=bindings?.fields?.[definition.key];const optionId=binding?.options?.[definition.option];
    if(typeof binding?.id!=='string'||!binding.id||typeof optionId!=='string'||!optionId)throw new Error('Missing private canary bindings.');
    return Object.freeze({fieldId:binding.id,name:definition.name,singleSelectOptionId:optionId,optionName:definition.optionName});
  });
}
const keys=['repository','repositoryId','issueNumber','issueId'];
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function snapshot(value,target,definitions) {
  if (!value || keys.some(k=>value[k]!==target[k])) throw new Error('Canary repository or issue identity changed.');
  for (const expected of definitions) {
    const matches=value.fieldDefinitions?.filter(f=>f.id===expected.fieldId) ?? [];
    if(matches.length!==1 || matches[0].name!==expected.name || matches[0].dataType!=='SINGLE_SELECT'
      || !matches[0].options?.some(o=>o.id===expected.singleSelectOptionId && o.name===expected.optionName)) throw new Error('Canary field or option binding changed.');
  }
  if(!Array.isArray(value.fieldValues))throw new Error('Missing canary field values.');
  const fields=value.fieldValues.map(v=>{
    if(typeof v?.fieldId!=='string'||!v.fieldId)throw new Error('Unsupported or duplicate canary field values.');
    if(typeof v.optionId==='string'&&v.optionId)return {fieldId:v.fieldId,optionId:v.optionId};
    if(v.valueType==='text'&&typeof v.value==='string')return {fieldId:v.fieldId,valueType:'text',value:v.value};
    if(v.valueType==='number'&&typeof v.value==='number'&&Number.isFinite(v.value))return {fieldId:v.fieldId,valueType:'number',value:v.value};
    if(v.valueType==='date'&&typeof v.value==='string'&&v.value)return {fieldId:v.fieldId,valueType:'date',value:v.value};
    if(v.valueType==='multi-select'&&Array.isArray(v.optionIds)&&v.optionIds.every(id=>typeof id==='string'&&id)
      &&new Set(v.optionIds).size===v.optionIds.length)return {fieldId:v.fieldId,valueType:'multi-select',optionIds:[...v.optionIds].sort()};
    throw new Error('Unsupported or duplicate canary field values.');
  }).sort((a,b)=>String(a.fieldId).localeCompare(String(b.fieldId),'en'));
  if(new Set(fields.map(v=>v.fieldId)).size!==fields.length)throw new Error('Unsupported or duplicate canary field values.');
  if(fields.some(v=>definitions.some(field=>field.fieldId===v.fieldId)&&typeof v.optionId!=='string'))throw new Error('Canary fields must remain single-select.');
  return fields;
}
function selected(values,fields) {return values.filter(v=>fields.some(f=>f.fieldId===v.fieldId));}
function unselected(values,fields) {return values.filter(v=>!fields.some(f=>f.fieldId===v.fieldId));}
function restorationFields(current,original,fields) {
  return fields.filter(f=>(current.find(v=>v.fieldId===f.fieldId)?.optionId ?? null)!==(original.find(v=>v.fieldId===f.fieldId)?.optionId ?? null)).map(f=>{
    const prior=original.find(v=>v.fieldId===f.fieldId);
    return prior ? {fieldId:f.fieldId,singleSelectOptionId:prior.optionId} : {fieldId:f.fieldId,delete:true};
  });
}
export async function runIssueFieldCanary({target,read,write,saveEvidence,actorId,bindings,apply=false,verifyExistingOptions=false,
 isTargetEligible,valueCanWrite,onCompensationStart=()=>{}}={}) {
  if(typeof apply!=='boolean')throw new Error('Canary apply must be boolean.');
  if(typeof verifyExistingOptions!=='boolean')throw new Error('Canary existing-option verification must be boolean.');
  if(!FIELD_CANARY_TARGETS.some(t=>keys.every(k=>t[k]===target?.[k])))throw new Error('Unknown canary target.');
  if(apply && actorId!=='14937399')throw new Error('Canary mutation requires the delegated interactive operator.');
  if(typeof read!=='function' || typeof saveEvidence!=='function' || (apply && typeof write!=='function'))throw new Error('Missing canary adapter.');
  if(typeof isTargetEligible!=='function'||typeof valueCanWrite!=='function'||typeof onCompensationStart!=='function')throw new Error('Canary eligibility checks are required.');
  const fields=compileCanaryFields(bindings);
  const initial=await read();const original=snapshot(initial,target,fields);
  if(isTargetEligible(initial)!==true)throw new Error('Canary target must remain closed and untyped.');
  const assertCanaryMutationAllowed=value=>{
    if(isTargetEligible(value)!==true)throw new Error('Canary target eligibility changed during the test.');
    if(apply&&valueCanWrite(value)!==true)throw new Error('Canary write capability changed during the test.');
  };
  for(const prior of selected(original,fields)) {
    if(!initial.fieldDefinitions.find(f=>f.id===prior.fieldId).options.some(o=>o.id===prior.optionId))throw new Error('Original canary field option cannot be restored.');
  }
  // Every later read must retain the options needed for compensation.
  const readSnapshot=async({requireCanaryEligibility=false}={})=>{
    const value=await read();const current=snapshot(value,target,fields);
    for(const prior of selected(original,fields)) {
      if(!value.fieldDefinitions.find(f=>f.id===prior.fieldId).options.some(o=>o.id===prior.optionId))throw new Error('Original option is no longer available.');
    }
    if(requireCanaryEligibility)assertCanaryMutationAllowed(value);
    return {value,fields:current};
  };
  await saveEvidence({phase:'prepared',target,actorId,originalValues:original,originalHash:hash(original),apply,verifyExistingOptions});
  if(!apply)return {mutationsRequested:false,originalHash:hash(original)};
  if(fields.some(f=>original.some(v=>v.fieldId===f.fieldId && v.optionId===f.singleSelectOptionId)))throw new Error('Each canary field must start with a different value to prove the test write.');
  if(!equal((await readSnapshot({requireCanaryEligibility:true})).fields,original))throw new Error('Canary changed before mutation; no write requested.');
  const testValues=fields.map(f=>({fieldId:f.fieldId,optionId:f.singleSelectOptionId})).sort((a,b)=>a.fieldId.localeCompare(b.fieldId,'en'));
  let testFailed=false;
  let clearingRequested=false;
  let existingOptionsRestored=false;
  try {
    await write(fields.map(f=>({fieldId:f.fieldId,singleSelectOptionId:f.singleSelectOptionId})));
    const writtenReadback=await readSnapshot({requireCanaryEligibility:true});const written=writtenReadback.fields;
    if(!equal(selected(written,fields),testValues))throw new Error('Canary write readback differs.');
    if(!equal(unselected(written,fields),unselected(original,fields)))throw new Error('Unrelated canary fields changed during the test write.');
    await saveEvidence({phase:'write-verified',target,writtenHash:hash(written)});
    if(verifyExistingOptions) {
      // Use only the already-approved options. Prove their restoration before
      // compensating the outer test back to the complete original vector.
      const clear=fields.map(f=>({fieldId:f.fieldId,delete:true}));
      await saveEvidence({phase:'existing-options-prepared',target,originalValues:written,originalHash:hash(written),clear});
      if(!equal((await readSnapshot({requireCanaryEligibility:true})).fields,written))throw new Error('Canary changed before existing-option clear.');
      clearingRequested=true;
      await write(clear);
      const clearedReadback=await readSnapshot({requireCanaryEligibility:true});const cleared=clearedReadback.fields;
      if(!equal(cleared,unselected(written,fields)))throw new Error('Existing-option clear readback differs.');
      await saveEvidence({phase:'existing-options-cleared',target,clearedHash:hash(cleared)});
      const restore=restorationFields(cleared,written,fields);
      await saveEvidence({phase:'existing-options-restore-intent',target,restore});
      if(!equal((await readSnapshot({requireCanaryEligibility:true})).fields,cleared))throw new Error('Canary changed before existing-option restoration.');
      // Once restoration is requested, a later absence may be another actor's
      // deletion. Never attribute it to our earlier clear, even on a lost reply.
      clearingRequested=false;
      await write(restore);
      const readback=(await readSnapshot({requireCanaryEligibility:true})).fields;
      if(!equal(readback,written))throw new Error('Existing-option restoration readback differs.');
      await saveEvidence({phase:'existing-options-restored',target,restoredHash:hash(readback)});
      existingOptionsRestored=true;
    }
  } catch {testFailed=true;}
  onCompensationStart();
  // A rejected/lost response does not prove that the write was absent.
  // Re-read even after a failed write, and never overwrite a third-party value.
  let restored;
  let auditError=false;
  try {
    const current=(await readSnapshot()).fields;
    if(!equal(unselected(current,fields),unselected(original,fields)))throw new Error('Concurrent unrelated-field change.');
    for(const field of fields) {
      const value=current.find(v=>v.fieldId===field.fieldId)?.optionId ?? null;
      const prior=original.find(v=>v.fieldId===field.fieldId)?.optionId ?? null;
      if(value!==prior && value!==field.singleSelectOptionId && !(clearingRequested && value===null))throw new Error('Concurrent selected-field change.');
    }
    if(!equal(selected(current,fields),selected(original,fields))) {
      const restore=restorationFields(current,original,fields);
      try {await saveEvidence({phase:'restore-intent',target,restore});} catch {auditError=true;}
      // The original snapshot was saved before mutation. An audit outage
      // cannot prevent compensation after identity and value checks pass.
      if(!equal((await readSnapshot()).fields,current))throw new Error('Canary changed before final compensation.');
      try {await write(restore);} catch {
        // Do not repeat an uncertain restore. Fresh readback decides its state.
      }
    }
    restored=(await readSnapshot()).fields;
    if(!equal(restored,original))throw new Error('Original complete field state differs.');
    try {await saveEvidence({phase:'restored',target,restoredHash:hash(restored),testSucceeded:!testFailed});} catch {auditError=true;}
  } catch {
    try {await saveEvidence({phase:'restoration-held',target});} catch { /* Preserve the already-saved original snapshot. */ }
    throw new Error('Canary restoration held; preserve the snapshot and inspect current state without retry.');
  }
  if(testFailed || auditError)throw new Error('Canary test failed; original values independently restored.');
  return {mutationsRequested:true,restored:true,originalHash:hash(original),restoredHash:hash(restored),existingOptionsRestored};
}
