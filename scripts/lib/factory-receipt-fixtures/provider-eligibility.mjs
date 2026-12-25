/** Offline eligibility contract model, not an extension of production UHP or Core. */
import { validateProposal } from './contract.mjs';
const risks=['R0','R1','R2','R3'];
const riskRank=r=>risks.indexOf(r);

/**
 * Provider descriptors come from a separately trusted catalog fixture, never the proposal
 * or adapter's own claim. Compatible replacement is pre-dispatch eligibility only.
 * Any previously ambiguous effect requires reconciliation, not adapter failover.
 */
export function evaluateFixtureEligibility(proposal,evidence,validatedCatalog,selectedId,context) {
  const a=validateProposal(proposal,evidence);
  if(!context||context.tenantId!==proposal.tenantId||context.workspaceId!==proposal.workspaceId||context.state!=='not_dispatched'||context.priorOutcome!=='none'||context.authority!=='none') {
    return {eligible:false,code:'SCOPE_OR_RECONCILIATION_REQUIRED',dispatch:'disabled',authority:'none'};
  }
  if(context.egress!=='none'||context.capability!==a.capability||context.protocol!=='aion.factory.adapter.v1'||riskRank(context.risk)<0||
     !Number.isInteger(context.budgetUnits)||context.budgetUnits<1) {
    return {eligible:false,code:'INVALID_ADMISSION_CONTEXT',dispatch:'disabled',authority:'none'};
  }
  const d=validatedCatalog.get(selectedId);
  if(!d || d.id!==selectedId||d.trustedFixture!==true||d.protocol!==context.protocol||d.active!==true||
      !Array.isArray(d.tenants)||!d.tenants.includes(context.tenantId)||!Array.isArray(d.workspaces)||!d.workspaces.includes(context.workspaceId)||
      !Array.isArray(d.capabilities)||!d.capabilities.includes(context.capability)||d.egress!==context.egress||
      riskRank(d.maxRisk)<riskRank(context.risk)||!Number.isInteger(d.maxBudgetUnits)||d.maxBudgetUnits<context.budgetUnits) {
    return {eligible:false,code:'INCOMPATIBLE_PROVIDER',dispatch:'disabled',authority:'none'};
  }
  return {eligible:true,code:'ELIGIBLE_NOT_AUTHORIZED',adapterId:selectedId,artifactDigest:a.artifactDigest,externalRef:a.externalRef,dispatch:'disabled',authority:'none'};
}

/** Inert UHP-shaped fake adapter, deliberately not wired to receipt ingress. */
export class InertHarnessFixture {
  constructor(id) { this.id=id;this.runCalls=0;this.cancelCalls=0; }
  listHarnesses() { return [{id:this.id,kind:'synthetic-inert',capabilities:['code.review']}]; }
  supports(id) { return id===this.id; }
  async run() { this.runCalls++; throw Error('NO_DISPATCH_AUTHORITY'); }
  async cancel() { this.cancelCalls++; throw Error('NO_RUNNING_HARNESS'); }
}
