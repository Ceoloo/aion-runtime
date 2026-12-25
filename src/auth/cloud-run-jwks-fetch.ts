/**
 * Opt-in host adapter, not a new authentication provider.
 *
 * Cloud Run IAM authenticates Runtime's own service identity to the pinned
 * IdP service. Sentinel still validates the Keycloak application bearer and
 * resolves the exact durable Principal on every authenticated request. No
 * cloud SDK, service key, caller credential, public-invoker or fallback.
 * Network admission is an independent infrastructure gate.
 */
export function createCloudRunJwksFetch(
  issuer: string,
  fetchImpl: typeof fetch = fetch,
): typeof fetch {
  const u = new URL(issuer);
  if (u.protocol !== 'https:' || !u.hostname.endsWith('.run.app') ||
      u.username || u.password || u.port || u.search || u.hash ||
      u.href !== issuer || !/^\/realms\/[A-Za-z0-9_-]+$/.test(u.pathname)) {
    throw new TypeError('private JWKS transport requires the exact HTTPS managed service realm issuer');
  }
  // Use the service URL (origin), NOT the realm issuer or Keycloak token aud.
  const metadata = new URL('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity');
  metadata.searchParams.set('audience', u.origin);
  const jwks = issuer + '/protocol/openid-connect/certs';
  const deny = () => new Error('private JWKS transport unavailable');

  return async (input, init) => {
    // No generic proxy. No destination/header received from untrusted users.
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : undefined;
    if (url !== jwks || init?.method !== 'GET' || init.body != null) throw deny();
    const signal = init.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(3000)])
      : AbortSignal.timeout(3000);
    try {
      signal.throwIfAborted();
      const identity = await fetchImpl(metadata.href, {
        method: 'GET', redirect: 'error', signal,
        headers: { 'Metadata-Flavor': 'Google' },
      });
      if (identity.status !== 200 || identity.redirected ||
          identity.headers.get('Metadata-Flavor')?.toLowerCase() !== 'google') throw deny();
      const token = (await identity.text()).trim();
      if (token.length < 20 || token.length > 16384 ||
          !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) throw deny();
      // Only the recipient verifies Google signature, exact audience & IAM.
      // Do not attach anything to another URL or follow a redirect.
      const response = await fetchImpl(jwks, {
        method: 'GET', redirect: 'error', signal,
        headers: {
          Accept: 'application/json, application/jwk-set+json',
          'X-Serverless-Authorization': 'Bearer ' + token,
        },
      });
      if (response.status !== 200 || response.redirected) throw deny();
      return response;
    } catch {
      // Errors cannot leak either identity token or upstream response body.
      throw deny();
    }
  };
}
