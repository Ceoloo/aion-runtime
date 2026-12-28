import { setTimeout as sleep } from 'node:timers/promises';
import {
  buildExternalIdempotencyKey,
  capability,
  createExternalSideEffect,
  formatServiceKey,
  hashExternalResult,
  type Capability,
  type ExecutionAdapter,
  type ExecutionRequest,
  type ExecutionResult,
  type ExternalSideEffect,
} from '@aion/core';
import { isUncertain, type SideEffectLedger } from '../crm/side-effect-ledger.js';
import { isUncertainFailure } from '../crm/write-outcome.js';
import {
  CRM_CONTACT_UPSERT_MIN_CONFIDENCE,
  GHL_API_VERSION,
  GHL_DISABLED_ACTIONS,
} from './constants.js';
import { validateGhlPayload } from './payload-validation.js';
import type { GhlBackend, GhlBackendResult, GhlMutationKind } from './types.js';
import { isGhlReadAction } from './types.js';
import { sharedFakeGhlBackend } from './fake-ghl-backend.js';
import {
  assessLiveCustomerWrite,
  isProtectedLiveGhlRecord,
  rememberLiveFixtureRecord,
  SYNTHETIC_TO_PRODUCTION_DENIED,
} from './production-write-eligibility.js';

export { GHL_API_VERSION, CRM_CONTACT_UPSERT_MIN_CONFIDENCE, GHL_DISABLED_ACTIONS };

const CRM_ACTIONS: Record<string, GhlMutationKind> = {
  'crm.contact.read': 'contact.read',
  'crm.contact.search': 'contact.search',
  'crm.contact.enrich': 'contact.enrich',
  'crm.contact.update': 'contact.update',
  'crm.opportunity.read': 'opportunity.read',
  'crm.opportunity.search': 'opportunity.search',
  'crm.opportunity.create': 'opportunity.create',
  'crm.opportunity.update': 'opportunity.update',
  'crm.pipeline.read': 'pipeline.read',
  'crm.conversation.read': 'conversation.read',
  'crm.conversation.send': 'conversation.send',
  'crm.appointment.read': 'appointment.read',
  'crm.appointment.create': 'appointment.create',
  'crm.note.create': 'note.create',
  'crm.task.create': 'task.create',
  'crm.message.draft': 'message.draft',
  'crm.message.send': 'message.send',
  // M004 continuity — map mock capability onto contact.update semantics.
  'client.ghl.contact.upsert': 'contact.update',
};

/** Enabled lead-workflow capabilities for AIO-17 first slice (+ Phase A reads). */
export const MISSION_009_CAPABILITIES: Capability[] = [
  capability('crm.contact.read'),
  capability('crm.contact.search'),
  capability('crm.contact.enrich'),
  capability('crm.contact.update'),
  capability('crm.opportunity.read'),
  capability('crm.opportunity.search'),
  capability('crm.opportunity.create'),
  capability('crm.opportunity.update'),
  capability('crm.pipeline.read'),
  capability('crm.conversation.read'),
  capability('crm.conversation.send'),
  capability('crm.appointment.read'),
  capability('crm.appointment.create'),
  capability('crm.note.create'),
  capability('crm.task.create'),
  capability('crm.message.draft'),
  capability('crm.message.send'),
];

export interface GhlAdapterDeps {
  sideEffects: SideEffectLedger;
  backend?: GhlBackend;
  /**
   * SHA-256 denylist of live record ids. Defaults to the production set.
   * Tests pass a stand-in hash so the suite never needs a real contact id.
   */
  protectedRecordHashes?: readonly string[];
  /** How long a duplicate waits for the write that is already running. */
  settleWaitMs?: number;
}

/**
 * Governed GHL / CRM adapter (AIO-17 lead-workflow slice).
 *
 * Claims every write in the external side-effect ledger before sending it and
 * settles the claim afterwards, so one key is sent at most once whatever happens
 * in between. Uncertain outcomes are recorded as failed+ambiguous and are never
 * auto-repeated; a clear rejection frees the key for another attempt. Disabled capabilities return CAPABILITY_DISABLED.
 * Never called until Runtime policy has ALLOWed.
 */
export class GhlAdapter implements ExecutionAdapter {
  readonly name = 'ghl-adapter';
  private readonly sideEffects: SideEffectLedger;
  private readonly backend: GhlBackend;
  private readonly protectedRecordHashes: readonly string[] | undefined;
  private readonly settleWaitMs: number;

  constructor(deps: GhlAdapterDeps) {
    this.sideEffects = deps.sideEffects;
    this.backend = deps.backend ?? sharedFakeGhlBackend;
    this.protectedRecordHashes = deps.protectedRecordHashes;
    this.settleWaitMs = deps.settleWaitMs ?? 5_000;
  }

  canHandle(request: ExecutionRequest): boolean {
    return Object.prototype.hasOwnProperty.call(CRM_ACTIONS, request.capability);
  }

  /** Gives a write that is running now a moment to finish. One left behind by a crash is not waited for. */
  private async awaitSettled(held: ExternalSideEffect): Promise<ExternalSideEffect> {
    const deadline = Math.min(Date.now() + this.settleWaitMs, Date.parse(held.performedAt) + 60_000);
    let latest = held;
    while (latest.status === 'pending' && Date.now() < deadline) {
      await sleep(Math.min(100, this.settleWaitMs));
      latest = (await this.sideEffects.getByIdempotencyKey(held.idempotencyKey, held.tenantId)) ?? latest;
    }
    return latest;
  }

  /** The answer a key already has, or nothing when it is free for another attempt. */
  private answerFromLedger(
    held: ExternalSideEffect,
    action: GhlMutationKind,
    startedAt: string,
  ): ExecutionResult | undefined {
    const completedAt = new Date().toISOString();
    if (held.status === 'succeeded' || held.status === 'replayed') {
      return {
        status: 'succeeded',
        output: {
          provider: 'ghl',
          backend: this.backend.name,
          idempotentReplay: true,
          sideEffectId: held.sideEffectId,
          idempotencyKey: held.idempotencyKey,
          externalResourceId: held.externalResourceId,
          externalRequestId: held.externalRequestId,
          action,
          body: held.metadata?.['body'] ?? {},
          apiVersion: GHL_API_VERSION,
        },
        executor: this.name,
        startedAt,
        completedAt,
        durationMs: 1,
        cost: { units: 0, tokens: 0 },
        metadata: {
          adapter: this.name,
          provider: 'ghl',
          idempotentReplay: true,
          sideEffectId: held.sideEffectId,
          apiVersion: GHL_API_VERSION,
        },
      };
    }
    if (!isUncertain(held)) return undefined;

    // Not sent again: either it is running now, or nobody knows how it ended.
    const { code, message } =
      held.status === 'pending'
        ? {
            code: 'WRITE_NOT_SETTLED',
            message: 'this write was started and has no recorded outcome yet; it is not sent again',
          }
        : {
            code: 'AMBIGUOUS_WRITE_NOT_REPLAYED',
            message: 'prior write outcome was ambiguous; refusing automatic repeat — operator must decide',
          };
    return {
      status: 'failed',
      output: {
        provider: 'ghl',
        backend: this.backend.name,
        action,
        errorCode: code,
        errorMessage: message,
        retryable: false,
        sideEffectId: held.sideEffectId,
        idempotencyKey: held.idempotencyKey,
        apiVersion: GHL_API_VERSION,
      },
      executor: this.name,
      startedAt,
      completedAt,
      durationMs: 1,
      cost: { units: 0, tokens: 0 },
      error: { code, message, retryable: false },
      metadata: {
        adapter: this.name,
        provider: 'ghl',
        ambiguousWrite: true,
        sideEffectId: held.sideEffectId,
      },
    };
  }

  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    const startedAt = new Date().toISOString();
    const action = CRM_ACTIONS[request.capability];
    if (!action) {
      return fail(this.name, startedAt, 'UNSUPPORTED_CAPABILITY', request.capability);
    }

    // AIO-17: conversation read/send + appointment create are defined but disabled.
    if (GHL_DISABLED_ACTIONS.has(action)) {
      return fail(
        this.name,
        startedAt,
        'CAPABILITY_DISABLED',
        `capability ${request.capability} (${action}) is defined but disabled in the AIO-17 lead-workflow slice`,
      );
    }

    const tenantId = resolveTenantId(request);
    if (!tenantId) {
      return fail(
        this.name,
        startedAt,
        'TENANT_REQUIRED',
        'crm adapters require a tenant verified by Runtime',
      );
    }

    const serviceKey =
      (typeof request.command.metadata?.['serviceKey'] === 'string'
        ? request.command.metadata['serviceKey']
        : undefined) ??
      formatServiceKey(
        request.capability === 'client.ghl.contact.upsert'
          ? 'crm.contact.update'
          : request.capability,
        1,
      );

    const executionId = request.command.executionId;
    if (!executionId) {
      return fail(
        this.name,
        startedAt,
        'EXECUTION_ID_REQUIRED',
        'crm adapters require command.executionId for side-effect attribution',
      );
    }

    const payload = {
      ...(request.command.payload ?? {}),
    };

    // M004 upsert shape: { provider, contact: { email, ... } }
    if (
      request.capability === 'client.ghl.contact.upsert' &&
      payload['contact'] &&
      typeof payload['contact'] === 'object' &&
      !Array.isArray(payload['contact'])
    ) {
      const contact = payload['contact'] as Record<string, unknown>;
      if (!payload['email'] && typeof contact['email'] === 'string') {
        payload['email'] = contact['email'];
      }
      if (!payload['contactId'] && typeof contact['email'] === 'string') {
        payload['contactId'] =
          `ghl_contact_${String(contact['email']).replace(/[^a-z0-9]/gi, '_')}`;
      }
      if (!payload['fields']) {
        payload['fields'] = contact;
      }
      if (payload['matchConfidence'] === undefined) {
        payload['matchConfidence'] = 1;
      }
    }

    const payloadError = validateGhlPayload(action, payload);
    if (payloadError) {
      return fail(this.name, startedAt, payloadError.code, payloadError.message);
    }

    if (action === 'contact.update') {
      const confidenceGate = assertContactUpsertConfidence(payload);
      if (confidenceGate) {
        return fail(this.name, startedAt, confidenceGate.code, confidenceGate.message);
      }
    }

    const workspaceId =
      typeof payload['workspaceId'] === 'string' ? payload['workspaceId'] : tenantId;
    if (workspaceId !== tenantId && !workspaceId.startsWith(`${tenantId}:`)) {
      return fail(
        this.name,
        startedAt,
        'TENANT_WORKSPACE_MISMATCH',
        `workspace ${workspaceId} is not in tenant ${tenantId}`,
      );
    }

    const targetKey = targetFingerprint(action, payload);
    const idempotencyKey =
      (typeof payload['idempotencyKey'] === 'string' && payload['idempotencyKey'].length > 0
        ? payload['idempotencyKey']
        : undefined) ??
      buildExternalIdempotencyKey({
        executionId,
        tenantId,
        serviceKey,
        requestedAction: action,
        targetKey,
      });

    const existing = await this.sideEffects.getByIdempotencyKey(idempotencyKey, tenantId);
    const answered = existing && this.answerFromLedger(await this.awaitSettled(existing), action, startedAt);
    if (answered) return answered;

    const eligibility = assessLiveCustomerWrite({
      backendName: this.backend.name,
      action,
      payload,
      metadata: request.command.metadata ?? {},
      protectedHashes: this.protectedRecordHashes,
    });
    if (!eligibility.eligible) {
      return fail(
        this.name,
        startedAt,
        eligibility.code ?? SYNTHETIC_TO_PRODUCTION_DENIED,
        eligibility.message ??
          'synthetic evidence is not eligible for a live CRM write',
      );
    }

    const isWrite = !isGhlReadAction(action);
    const approvalId =
      typeof request.command.metadata?.['approvalId'] === 'string'
        ? request.command.metadata['approvalId']
        : undefined;
    const attempt = {
      executionId,
      tenantId,
      serviceKey,
      idempotencyKey,
      requestedAction: action,
      provider: 'ghl',
      ...(approvalId ? { approvalId } : {}),
    };
    const attemptMetadata = {
      capability: request.capability,
      backend: this.backend.name,
      apiVersion: GHL_API_VERSION,
    };

    // Record first, then send. Whoever holds the key already is the one that sends.
    let sideEffectId: string | undefined;
    if (isWrite) {
      const claim = await this.sideEffects.claim(
        createExternalSideEffect({ ...attempt, performedAt: startedAt, status: 'pending', metadata: attemptMetadata }),
      );
      if (!claim.claimed) {
        return (
          this.answerFromLedger(await this.awaitSettled(claim.effect), action, startedAt) ??
          fail(this.name, startedAt, 'WRITE_NOT_CLAIMED', 'another attempt at this write just ended; try again')
        );
      }
      sideEffectId = claim.effect.sideEffectId;
    }
    const settleFailed = (errorCode: string, errorMessage: string, ambiguousWrite: boolean) =>
      this.sideEffects.settle(
        createExternalSideEffect({
          ...attempt,
          ...(sideEffectId ? { sideEffectId } : {}),
          performedAt: new Date().toISOString(),
          status: 'failed',
          errorCode,
          errorMessage: errorMessage || errorCode,
          metadata: { ...attemptMetadata, ambiguousWrite },
        }),
      );

    let backendResult: GhlBackendResult;
    try {
      backendResult = await this.backend.execute({
        tenantId,
        workspaceId,
        action,
        payload,
        idempotencyKey,
      });
    } catch (err) {
      // Nobody knows how far it got. If this cannot be recorded either, the claim stays open.
      if (isWrite) {
        await settleFailed('GHL_AMBIGUOUS_WRITE', err instanceof Error ? err.message : 'unknown', true).catch(() => undefined);
      }
      throw err;
    }

    const completedAt = new Date().toISOString();

    if (!backendResult.ok) {
      const ambiguousWrite = isWrite && isUncertainFailure(backendResult);
      if (isWrite) await settleFailed(backendResult.errorCode, backendResult.errorMessage, ambiguousWrite);

      return {
        status: 'failed',
        output: {
          provider: 'ghl',
          backend: this.backend.name,
          action,
          errorCode: backendResult.errorCode,
          errorMessage: backendResult.errorMessage,
          retryable: ambiguousWrite ? false : (backendResult.retryable ?? false),
          ambiguousWrite,
          apiVersion: GHL_API_VERSION,
        },
        executor: this.name,
        startedAt,
        completedAt,
        durationMs: Math.max(1, Date.parse(completedAt) - Date.parse(startedAt) || 1),
        cost: { units: 1, tokens: 10 },
        error: {
          code: backendResult.errorCode,
          message: backendResult.errorMessage,
          retryable: ambiguousWrite ? false : (backendResult.retryable ?? false),
        },
        metadata: {
          adapter: this.name,
          provider: 'ghl',
          externalFailure: true,
          ambiguousWrite,
          apiVersion: GHL_API_VERSION,
        },
      };
    }

    if (
      eligibility.rememberResource &&
      !isProtectedLiveGhlRecord(
        backendResult.externalResourceId,
        this.protectedRecordHashes,
      )
    ) {
      rememberLiveFixtureRecord(backendResult.externalResourceId);
    }

    const resultHash = hashExternalResult(backendResult.body);
    const effect = createExternalSideEffect({
      ...attempt,
      ...(sideEffectId ? { sideEffectId } : {}),
      performedAt: completedAt,
      status: 'succeeded',
      externalResourceId: backendResult.externalResourceId,
      externalRequestId: backendResult.externalRequestId,
      resultHash,
      metadata: { ...attemptMetadata, body: backendResult.body },
    });

    const saved = isWrite
      ? { effect: await this.sideEffects.settle(effect), inserted: true }
      : await this.sideEffects.saveOnce(effect);
    const recorded: ExternalSideEffect = saved.effect;

    // Concurrent reads under one key: answer with the one recorded first.
    if (
      !saved.inserted &&
      (recorded.status === 'succeeded' || recorded.status === 'replayed')
    ) {
      return {
        status: 'succeeded',
        output: {
          provider: 'ghl',
          backend: this.backend.name,
          idempotentReplay: true,
          concurrentDeduped: true,
          sideEffectId: recorded.sideEffectId,
          idempotencyKey: recorded.idempotencyKey,
          externalResourceId: recorded.externalResourceId,
          externalRequestId: recorded.externalRequestId,
          action,
          body: recorded.metadata?.['body'] ?? backendResult.body,
          resultHash: recorded.resultHash ?? resultHash,
          apiVersion: GHL_API_VERSION,
        },
        executor: this.name,
        startedAt,
        completedAt,
        durationMs: Math.max(1, Date.parse(completedAt) - Date.parse(startedAt) || 1),
        cost: { units: 0, tokens: 0 },
        metadata: {
          adapter: this.name,
          provider: 'ghl',
          idempotentReplay: true,
          concurrentDeduped: true,
          sideEffectId: recorded.sideEffectId,
        },
      };
    }

    const legacyContact =
      request.capability === 'client.ghl.contact.upsert' &&
      request.command.payload?.['contact'] &&
      typeof request.command.payload['contact'] === 'object'
        ? (request.command.payload['contact'] as Record<string, unknown>)
        : undefined;

    const costUnits =
      request.capability === 'client.ghl.contact.upsert'
        ? 3
        : isGhlReadAction(action)
          ? 1
          : 4;
    const costTokens =
      request.capability === 'client.ghl.contact.upsert'
        ? 40
        : isGhlReadAction(action)
          ? 20
          : 60;

    return {
      status: 'succeeded',
      output: {
        provider: 'ghl',
        backend: this.backend.name,
        idempotentReplay: !saved.inserted,
        sideEffectId: recorded.sideEffectId,
        idempotencyKey: recorded.idempotencyKey,
        externalResourceId: recorded.externalResourceId,
        externalRequestId: recorded.externalRequestId,
        action,
        body: backendResult.body,
        resultHash,
        apiVersion: GHL_API_VERSION,
        ...(legacyContact ? { contact: legacyContact } : {}),
      },
      executor: this.name,
      startedAt,
      completedAt,
      durationMs: Math.max(1, Date.parse(completedAt) - Date.parse(startedAt) || 1),
      cost: { units: costUnits, tokens: costTokens },
      metadata: {
        adapter: this.name,
        provider: 'ghl',
        sideEffectId: recorded.sideEffectId,
        externalResourceId: recorded.externalResourceId,
        apiVersion: GHL_API_VERSION,
      },
    };
  }
}

function assertContactUpsertConfidence(
  payload: Record<string, unknown>,
): { code: string; message: string } | null {
  const hasContactId =
    typeof payload['contactId'] === 'string' && payload['contactId'].length > 0;
  const upsertIntent =
    payload['upsert'] === true ||
    payload['createIfMissing'] === true ||
    !hasContactId;
  if (!upsertIntent && hasContactId) {
    return null;
  }
  const confidence =
    typeof payload['matchConfidence'] === 'number'
      ? payload['matchConfidence']
      : typeof payload['confidence'] === 'number'
        ? payload['confidence']
        : undefined;
  if (confidence === undefined || confidence < CRM_CONTACT_UPSERT_MIN_CONFIDENCE) {
    return {
      code: 'CONTACT_UPSERT_CONFIDENCE_TOO_LOW',
      message: `contact upsert requires matchConfidence ≥ ${CRM_CONTACT_UPSERT_MIN_CONFIDENCE}`,
    };
  }
  return null;
}

/**
 * The tenant Runtime verified: the registered agent's own, or the one the
 * gateway put on the command. Metadata and payload are the caller's words and
 * are never read. An agent whose command names another tenant gets none.
 */
function resolveTenantId({ command }: ExecutionRequest): string | undefined {
  const own = command.actor.actorType === 'agent' ? command.actor.tenantId : undefined;
  if (own && command.tenantId && own !== command.tenantId) return undefined;
  return own ?? command.tenantId;
}

function targetFingerprint(
  action: GhlMutationKind,
  payload: Record<string, unknown>,
): string {
  const keys = [
    'contactId',
    'opportunityId',
    'pipelineId',
    'conversationId',
    'appointmentId',
    'email',
    'name',
    'body',
    'title',
    'stage',
    'query',
  ];
  const parts = keys
    .map((k) => (typeof payload[k] === 'string' ? `${k}=${payload[k]}` : ''))
    .filter(Boolean);
  return `${action}|${parts.join('|')}`;
}

function fail(
  executor: string,
  startedAt: string,
  code: string,
  message: string,
): ExecutionResult {
  const completedAt = new Date().toISOString();
  return {
    status: 'failed',
    output: { errorCode: code, errorMessage: message, apiVersion: GHL_API_VERSION },
    executor,
    startedAt,
    completedAt,
    durationMs: 1,
    cost: { units: 0 },
    error: { code, message, retryable: false },
    metadata: { adapter: executor, provider: 'ghl', apiVersion: GHL_API_VERSION },
  };
}
