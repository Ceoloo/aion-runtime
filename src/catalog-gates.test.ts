/** What needs a human gate is decided here, never by the risk a caller declares. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ApprovalGate,
  Command,
  EventEmitter,
  ExecutionRegistry,
  InMemoryApprovalStore,
  InMemoryEventSink,
  InMemoryRunRepository,
  InMemoryTelemetrySink,
  MockExecutionAdapter,
  PolicyEngine,
  Telemetry,
  buildMission001Catalog,
  buildMission002Catalog,
  buildMission009Catalog,
  capability,
  createHumanActor,
  newCommandId,
  newRequestId,
  type RiskLevel,
} from '@aion/core';
import { loadConfig } from './config.js';
import { CatalogGatedOrchestrator } from './catalog-gates.js';
import { DEFAULT_CAPABILITY_RISK, buildControlPlane } from './control-plane.js';

const CATALOG = [...buildMission001Catalog(), ...buildMission002Catalog(), ...buildMission009Catalog()];

test('every active catalog service is covered by the risk map, at its own risk or higher', () => {
  const active = CATALOG.filter((s) => s.status === 'active');
  assert.ok(active.length > 30);
  for (const service of active) {
    const mapped = DEFAULT_CAPABILITY_RISK[service.capability];
    assert.ok(mapped, `${service.serviceKey} is missing from the risk map`);
    assert.ok(mapped >= service.riskLevel, `${service.serviceKey} is mapped below its catalog risk`);
  }
});

test('a capability missing from the risk map is gated whatever risk the caller declares', async () => {
  const unknown = capability('crm.contact.erase');
  const cp = buildControlPlane(loadConfig({ DATABASE_URL: 'postgresql://unused@127.0.0.1:1/unused' }));
  try {
    for (const riskLevel of [undefined, 'R0', 'R1', 'R2'] as (RiskLevel | undefined)[]) {
      const decision = cp.policyEngine.evaluate(
        Command.parse({
          commandId: newCommandId(),
          requestId: newRequestId(),
          name: 'unmapped',
          actor: createHumanActor({ name: 'H', permissions: [unknown], maxRiskLevel: 'R3' }),
          capability: unknown,
          ...(riskLevel ? { riskLevel } : {}),
          createdAt: new Date().toISOString(),
        }),
      );
      assert.equal(decision.decision, 'REQUIRE_APPROVAL', `declared ${riskLevel ?? 'nothing'}`);
    }
  } finally {
    await cp.close();
  }
});

test('approvalRequired in the catalog gates every route to the capability, and only that one', async () => {
  const [note, task] = [capability('crm.note.create'), capability('crm.task.create')];
  const adapter = new MockExecutionAdapter({ name: 'mock', capabilities: [note, task] });
  const registry = new ExecutionRegistry();
  registry.register(adapter);
  const orchestrator = new CatalogGatedOrchestrator(
    {
      policyEngine: new PolicyEngine({ risk: { capabilityRisk: { [note]: 'R1', [task]: 'R1' } } }),
      registry,
      approvalGate: new ApprovalGate(new InMemoryApprovalStore()),
      runRepository: new InMemoryRunRepository(),
      events: new EventEmitter(new InMemoryEventSink()),
      telemetry: new Telemetry(new InMemoryTelemetrySink()),
    },
    { list: async () => CATALOG.map((s) => ({ ...s, approvalRequired: s.capability === note })) },
  );
  const actor = createHumanActor({ name: 'H', permissions: [note, task] });
  const submit = (cap: typeof note, metadata?: Record<string, unknown>) =>
    orchestrator.submit({ name: 'x', actor, capability: cap, ...(metadata ? { metadata } : {}) });

  assert.equal((await submit(note)).status, 'awaiting_approval');
  assert.equal((await submit(note, { approvalRequired: false })).status, 'awaiting_approval');
  assert.equal((await submit(task)).status, 'completed');
  // A mission continues with the metadata of the step that was approved.
  assert.equal((await submit(task, { approvalRequired: true })).status, 'completed');
});

test('a withdrawn service keeps its gate; an active version decides when there is one', async () => {
  const note = capability('crm.note.create');
  const service = CATALOG.find((s) => s.capability === note)!;
  type Row = { status: 'active' | 'deprecated' | 'inactive'; approvalRequired: boolean };
  const outcome = async (...rows: Row[]) => {
    const registry = new ExecutionRegistry();
    registry.register(new MockExecutionAdapter({ name: 'mock', capabilities: [note] }));
    const all = rows.map((row) => ({ ...service, ...row }));
    const orchestrator = new CatalogGatedOrchestrator(
      {
        policyEngine: new PolicyEngine({ risk: { capabilityRisk: { [note]: 'R1' } } }),
        registry,
        approvalGate: new ApprovalGate(new InMemoryApprovalStore()),
        runRepository: new InMemoryRunRepository(),
        events: new EventEmitter(new InMemoryEventSink()),
        telemetry: new Telemetry(new InMemoryTelemetrySink()),
      },
      // Filters the way Data does.
      { list: async (status = 'active') => all.filter((s) => status === 'all' || s.status === status) },
    );
    const actor = createHumanActor({ name: 'H', permissions: [note] });
    return (await orchestrator.submit({ name: 'x', actor, capability: note })).status;
  };

  assert.equal(await outcome({ status: 'deprecated', approvalRequired: true }), 'awaiting_approval');
  assert.equal(await outcome({ status: 'inactive', approvalRequired: true }), 'awaiting_approval');
  assert.equal(
    await outcome({ status: 'deprecated', approvalRequired: true }, { status: 'active', approvalRequired: false }),
    'completed',
  );
  assert.equal(
    await outcome({ status: 'deprecated', approvalRequired: false }, { status: 'active', approvalRequired: true }),
    'awaiting_approval',
  );
  assert.equal(await outcome(), 'completed');
});
