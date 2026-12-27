/** When a deployment has to keep tenants apart, and whose tenant new work gets. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { GatewayAuthConfig, Principal } from './auth/types.js';
import { separatesTenants, submitterTenant } from './tenant-boundary.js';

const principal = (...tenantIds: string[]): Principal => ({
  principalId: 'p', kind: 'operator', actorId: 'act_p', tenantIds, roles: ['invoke'],
});
const auth = (over: Partial<GatewayAuthConfig>, ...principals: Principal[]) => ({
  auth: {
    mode: 'required', provider: 'api-key',
    apiKeys: principals.map((p, i) => ({ token: `token-${i}`, principal: p })),
    ...over,
  } as GatewayAuthConfig,
});

test('several keys for one tenant are still one tenant', () => {
  assert.equal(separatesTenants(auth({}, principal('a'), principal('a'))), false);
});

test('a second tenant turns separation on, on its own key or a shared one', () => {
  assert.equal(separatesTenants(auth({}, principal('a'), principal('b'))), true);
  assert.equal(separatesTenants(auth({}, principal('a', 'b'))), true);
});

test('Keycloak is always separated; open mode never is', () => {
  assert.equal(separatesTenants(auth({ provider: 'keycloak' })), true);
  assert.equal(separatesTenants(auth({ mode: 'open' }, principal('a'), principal('b'))), false);
});

test('work takes the named tenant, or the only one the key has', () => {
  assert.equal(submitterTenant(principal('a', 'b'), 'b'), 'b');
  assert.equal(submitterTenant(principal('a'), undefined), 'a');
  assert.equal(submitterTenant(principal('a', 'b'), undefined), undefined);
  assert.equal(submitterTenant(null, undefined), undefined);
});
