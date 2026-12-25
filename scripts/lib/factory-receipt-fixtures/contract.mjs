/** Review-only factory proposal validation. This is not a Runtime grant, endpoint, or provider. */
import { createHash } from 'node:crypto';

export const sha256 = x => createHash('sha256').update(x).digest('hex');
export const canonical = x => {
  if (Array.isArray(x)) return '[' + x.map(canonical).join(',') + ']';
  if (x !== null && typeof x === 'object') return '{' + Object.keys(x).sort().map(k => JSON.stringify(k)+':'+canonical(x[k])).join(',') + '}';
  return JSON.stringify(x);
};
export const digest = value => sha256(canonical(value));
const id = x => typeof x==='string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(x);
const shortSha = x => typeof x==='string' && /^[0-9a-f]{40}$/.test(x) && !/^0+$/.test(x);
const hash = x => typeof x==='string' && /^[0-9a-f]{64}$/.test(x) && !/^0+$/.test(x);
function exact(obj, keys) {
  if (obj === null || typeof obj!=='object' || Array.isArray(obj) || Object.getPrototypeOf(obj)!==Object.prototype) return false;
  const descriptors=Object.getOwnPropertyDescriptors(obj);
  return Reflect.ownKeys(descriptors).length===keys.length&&keys.every(k=>Object.hasOwn(descriptors,k)&&descriptors[k].enumerable&&Object.hasOwn(descriptors[k],'value'));
}
function fail(ok,reason) { if (!ok) throw new Error(reason); }
export const safePath = x => typeof x==='string' && x.length<=160 && /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(x) &&
  x.split('/').every(seg=>seg!=='.'&&seg!=='..'&&seg!=='.git'&&seg!=='.github'&&seg!=='.env'&&!seg.startsWith('.env.'));
const sortedDistinct = a => Array.isArray(a) && a.length>0 && a.length<=64 &&
  a.every(safePath) && new Set(a).size===a.length && canonical(a)===canonical([...a].sort());
export const issueTuple = p => [p.tenantId,p.workspaceId,p.issueId,p.issueRevision,p.repoId,p.baseSha,p.allowedPaths];
export const externalRef = p => 'forge:'+digest(issueTuple(p));
export const approvalDigest = p => digest([p.tenantId,p.workspaceId,p.sourceInstance,p.issueId,p.issueRevision,p.repoId,p.baseSha,p.allowedPaths,p.authorId,p.planApproval.actorId]);
export const proposalDigest = p => digest(p);
const keys = ['schema','tenantId','workspaceId','source','sourceInstance','externalRef','issueId','issueRevision','repoId','baseSha','headSha','allowedPaths','authorId','diffSha256','planApproval','testEvidence','reviewEvidence','ciEvidence','proposalRef','repairCount','dispatch','authority','evidenceKind'];

/**
 * Check against independent pre-approved synthetic fixture records. Caller digest shape is NEVER sufficient.
 * trusted is separate fixture evidence assembled by the test, not supplied as part of the proposal.
 * actor identities and result digests here are mock attestations ONLY, never actual authorization.
 */
export function validateProposal(p,trusted) {
  fail(exact(p,keys),'INVALID_PROPOSAL_SHAPE');
  fail(p.schema==='aion.factory.proposal.v1'&&p.source==='forge'&&p.dispatch==='disabled'&&p.authority==='none'&&p.evidenceKind==='synthetic_fixture','INVALID_BOUNDARY');
  fail([p.tenantId,p.workspaceId,p.sourceInstance,p.issueId,p.issueRevision,p.repoId,p.authorId,p.proposalRef].every(id),'INVALID_IDENTIFIER');
  fail(shortSha(p.baseSha)&&shortSha(p.headSha)&&p.baseSha!==p.headSha&&hash(p.diffSha256),'INVALID_REVISION');
  fail(sortedDistinct(p.allowedPaths),'INVALID_SCOPE');
  fail(Number.isSafeInteger(p.repairCount)&&p.repairCount>=0&&p.repairCount<=2,'REPAIR_LIMIT');
  fail(p.externalRef===externalRef(p),'INVALID_CORRELATION');
  fail(exact(p.planApproval,['actorId','digest'])&&id(p.planApproval.actorId)&&p.planApproval.actorId!==p.authorId&&hash(p.planApproval.digest)&&p.planApproval.digest===approvalDigest(p),'INVALID_PLAN_APPROVAL');
  for (const e of [p.testEvidence,p.ciEvidence]) {
    fail(exact(e,['headSha','digest','passed'])&&e.passed===true&&e.headSha===p.headSha&&hash(e.digest),'INVALID_TEST_CI_EVIDENCE');
  }
  fail(exact(p.reviewEvidence,['actorId','headSha','digest','verdict'])&&id(p.reviewEvidence.actorId)&&p.reviewEvidence.actorId!==p.authorId&&
    p.reviewEvidence.headSha===p.headSha&&p.reviewEvidence.verdict==='approved'&&hash(p.reviewEvidence.digest),'INVALID_INDEPENDENT_REVIEW');

  fail(trusted && trusted.kind==='synthetic_fixture' && trusted.active===true,'NO_TRUSTED_FIXTURE');
  fail(canonical(issueTuple(p))===canonical(trusted.issueTuple)&&p.sourceInstance===trusted.sourceInstance&&p.authorId===trusted.authorId,'SCOPE_MISMATCH');
  fail(canonical(p.planApproval)===canonical(trusted.planApproval),'UNVERIFIED_PLAN_APPROVAL');
  fail(p.headSha===trusted.headSha&&p.proposalRef===trusted.proposalRef&&p.repairCount===trusted.repairCount,'UNVERIFIED_PROPOSAL_REF');
  fail(typeof trusted.diff==='string'&&sha256(trusted.diff)===p.diffSha256&&Array.isArray(trusted.changedPaths)&&trusted.changedPaths.length>0&&
    trusted.changedPaths.every(x=>safePath(x)&&p.allowedPaths.includes(x)),'UNVERIFIED_DIFF_OR_PATHS');
  fail(canonical(p.testEvidence)===canonical(trusted.testEvidence)&&canonical(p.ciEvidence)===canonical(trusted.ciEvidence)&&canonical(p.reviewEvidence)===canonical(trusted.reviewEvidence),
    'UNVERIFIED_EVIDENCE');
  return Object.freeze({artifactDigest:proposalDigest(p),externalRef:p.externalRef,capability:'code.review',dispatch:'disabled',authority:'none'});
}
