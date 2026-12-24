/**
 * UIF-003: local-only governed connector intake, mounted inside existing Runtime.
 * These operations MUST NOT create a command, run, approval, job or dispatch.
 */
import { newRequestId, RequestId } from '@aion/core';
import type { DataLayer } from '@aion/data';
import type { AuthMode, Principal } from '../auth/types.js';
import { currentTenantId } from '../tenant-context.js';
import { RuntimeConnectorRegistry, type ConnectorScope, type ConnectorRegistryDependencies } from './connector-registry.js';

type ReceiptKey = ConnectorScope & {externalRef:string;bindingVersion:number};
type ReceiptInput = ReceiptKey & {capability:string;requestId:string};
export interface ConnectorReceiptStore {
  acceptOnce(input:ReceiptInput):Promise<unknown>;
  getReceipt(key:ReceiptKey):Promise<unknown>;
}
export interface ConnectorResponse {status:number;body:unknown}
const id=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const cap=/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;
function valid(v:unknown,pattern:RegExp):v is string {
  return typeof v==='string' && v.trim()===v && pattern.test(v);
}
function record(v:unknown):Record<string,unknown>|undefined {
  return v!==null && typeof v==='object' && !Array.isArray(v) ? v as Record<string,unknown> : undefined;
}
function error(status:number,code:string):ConnectorResponse {return {status,body:{error:code}};}
interface ReceiptView {
  externalRef:string;requestId:string;capability:string;state:'received';createdAt:string;dispatch:'disabled';
}
function receiptView(raw:unknown,key:ReceiptKey,expectedCapability?:string):ReceiptView|undefined {
  const r=record(raw);
  if(!r || r.state!=='received' || Object.entries(key).some(([k,v])=>k!=='bindingVersion' && r[k]!==v) ||
    typeof r.bindingVersion!=='number' || !Number.isSafeInteger(r.bindingVersion) || r.bindingVersion<1 ||
    !valid(r.capability,cap) || r.capability.length>128 ||
    (expectedCapability!==undefined && r.capability!==expectedCapability) ||
    !valid(r.requestId,id) || !RequestId.safeParse(r.requestId).success ||
    typeof r.createdAt!=='string' || !Number.isFinite(Date.parse(r.createdAt))) return undefined;
  return {externalRef:key.externalRef,requestId:r.requestId,capability:r.capability,state:'received',
    createdAt:r.createdAt,dispatch:'disabled'};
}
function stillScoped(scope:ConnectorScope, expiresAt:string):boolean {
  return currentTenantId()===scope.tenantId && Date.parse(expiresAt)>Date.now();
}

export class GovernedConnectorGateway {
  constructor(private readonly registry:RuntimeConnectorRegistry,private readonly receipts:ConnectorReceiptStore) {}

  async submit(principal:Principal|null,source:unknown,sourceInstance:unknown,body:unknown):Promise<ConnectorResponse> {
    const r=record(body);
    // An external reference identifies the task. No prompts, user-supplied
    // identity, authority, request IDs, budget, tool selectors, or payloads.
    if(!r || Object.keys(r).length!==2 || !Object.keys(r).every(k=>['externalRef','capability'].includes(k)) ||
       !valid(r.externalRef,id) || !valid(r.capability,cap) || r.capability.length>128) return error(400,'invalid_connector_request');
    const check=await this.registry.admit(principal,{source,sourceInstance,operation:'intent.submit',capability:r.capability});
    if(!check.ok) return error(check.status,check.code);
    const {scope,bindingVersion,expiresAt}=check.admission;
    const key:ReceiptKey={...scope,externalRef:r.externalRef,bindingVersion};
    if(!stillScoped(scope,expiresAt)) return error(403,'connector_denied');
    try{
      const result=record(await this.receipts.acceptOnce({...key,capability:r.capability,requestId:newRequestId()}));
      if(!stillScoped(scope,expiresAt)) return error(403,'connector_denied');
      // No detail about competing owner/capability or binding changes.
      if(!result) return error(409,'intake_conflict_or_unavailable');
      const receipt=receiptView(result.receipt,key,r.capability);
      if(!receipt || typeof result.inserted!=='boolean') return error(503,'intake_uncertain');
      return {status:result.inserted?202:200,body:{receipt,replayed:!result.inserted}};
    }catch{
      // Commit may have occurred: caller may reconcile only the same ref.
      return error(503,'intake_uncertain');
    }
  }

  async getReceipt(principal:Principal|null,source:unknown,sourceInstance:unknown,externalRef:unknown):Promise<ConnectorResponse>{
    if(!valid(externalRef,id)) return error(400,'invalid_connector_request');
    const check=await this.registry.admit(principal,{source,sourceInstance,operation:'reference.read'});
    if(!check.ok) return error(check.status,check.code);
    const {scope,bindingVersion,expiresAt}=check.admission;
    const key:ReceiptKey={...scope,externalRef,bindingVersion};
    try{
      const raw=await this.receipts.getReceipt(key);
      if(!stillScoped(scope,expiresAt)) return error(403,'connector_denied');
      const receipt=receiptView(raw,key);
      return receipt?{status:200,body:{receipt}}:error(404,'receipt_unavailable');
    }catch{return error(503,'connector_unavailable');}
  }

  async getReference(principal:Principal|null,source:unknown,sourceInstance:unknown,externalRef:unknown):Promise<ConnectorResponse>{
    const result=await this.registry.readReference(principal,source,sourceInstance,externalRef);
    return result.ok?{status:200,body:{reference:result.reference}}:error(result.status,result.code);
  }
}

type CandidateData = DataLayer & {
  connectorBindings: ConnectorRegistryDependencies['bindings'];
  interoperabilityLinks: ConnectorRegistryDependencies['links'];
  connectorIntents: ConnectorReceiptStore;
};
/** Fail closed with old serving pin; only the exact candidate proof job has
 * the required Data methods. Never fall back to in-memory state. */
export function createGovernedConnectorGateway(data:DataLayer,authMode:AuthMode):GovernedConnectorGateway {
  const candidate=data as DataLayer & Partial<CandidateData>;
  if(authMode!=='required' || typeof candidate.connectorBindings?.getActive!=='function' ||
     typeof candidate.interoperabilityLinks?.get!=='function' ||
     typeof candidate.connectorIntents?.acceptOnce!=='function' ||
     typeof candidate.connectorIntents?.getReceipt!=='function') {
    throw new Error('connector gateway requires compatible Data candidate and required authentication');
  }
  return new GovernedConnectorGateway(new RuntimeConnectorRegistry({
    authMode,bindings:candidate.connectorBindings,actors:data.actors,links:candidate.interoperabilityLinks,
  }),candidate.connectorIntents);
}

/** No secret or external reference in logging. Treat the entire prefix as
 * reserved even when disabled, so nothing falls through to general ingress. */
export function isConnectorRoute(path:string):boolean {
  return path==='/v1/connectors' || path.startsWith('/v1/connectors/');
}
export async function handleConnectorRoute(
  method:string,url:string,gateway:GovernedConnectorGateway,principal:Principal|null,readBody:()=>Promise<unknown>,
):Promise<ConnectorResponse>{
  if(url.includes('?')) return error(400,'invalid_connector_request');
  const match=/^\/v1\/connectors\/([^/]+)\/([^/]+)\/(intents|references)(?:\/([^/]+))?$/.exec(url);
  if(!match) return error(404,'connector_route_not_found');
  let source:string,instance:string,ref:string|undefined;
  try{
    source=decodeURIComponent(match[1]!);instance=decodeURIComponent(match[2]!);
    ref=match[4]===undefined?undefined:decodeURIComponent(match[4]);
  }catch{return error(400,'invalid_connector_request');}
  if(method==='POST' && match[3]==='intents' && ref===undefined){
    return gateway.submit(principal,source,instance,await readBody());
  }
  if(method==='GET' && ref!==undefined){
    return match[3]==='intents'?gateway.getReceipt(principal,source,instance,ref):gateway.getReference(principal,source,instance,ref);
  }
  return error(405,'connector_method_not_allowed');
}
