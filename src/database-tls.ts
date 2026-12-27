/**
 * How Runtime and the migration job verify the database server's certificate.
 *
 * Two things make a managed database with its own private CA fail verification
 * even when that CA is supplied:
 *   1. node-postgres lets TLS settings in the connection URL REPLACE the `ssl`
 *      option, so `?sslmode=require` silently discards DATABASE_SSL_CA.
 *   2. Such a certificate may name the server by an identifier that is not a
 *      hostname, so it can never match the IP address Runtime connects to.
 *
 * With DATABASE_SSL_CA set, the CA and the server name both come from the
 * environment and the URL cannot weaken them. Without it, nothing changes.
 * Verification is never turned off here.
 */
import { checkServerIdentity as checkHostname, type PeerCertificate } from 'node:tls';

export interface DatabaseTlsOptions {
  /** Use TLS for the database connection. */
  enabled: boolean;
  rejectUnauthorized: boolean;
  /** PEM bundle. More than one certificate is allowed, e.g. during a rotation. */
  ca?: string | undefined;
  /** The name the server's certificate must carry, when it is not the host in the URL. */
  serverName?: string | undefined;
}

export interface DatabaseSsl {
  rejectUnauthorized: boolean;
  ca?: string;
  checkServerIdentity?: (host: string, cert: PeerCertificate) => Error | undefined;
}

/** `sslmode` values that already mean "use TLS", so our stricter option can replace them. */
const TLS_MODES = new Set(['prefer', 'require', 'verify-ca', 'verify-full']);

/** Read DATABASE_SSL_CA and DATABASE_SSL_SERVER_NAME. Throws on an unusable combination. */
export function databaseTrustFromEnv(env: NodeJS.ProcessEnv): { ca?: string; serverName?: string } {
  const ca = env.DATABASE_SSL_CA?.trim() || undefined;
  const serverName = env.DATABASE_SSL_SERVER_NAME?.trim() || undefined;
  if (serverName && !ca) {
    throw new Error('DATABASE_SSL_SERVER_NAME requires DATABASE_SSL_CA');
  }
  return { ...(ca ? { ca } : {}), ...(serverName ? { serverName } : {}) };
}

/** Connection settings for node-postgres. Error messages never include the URL. */
export function databaseConnection(
  url: string,
  tls: DatabaseTlsOptions,
): { connectionString: string; ssl: DatabaseSsl | undefined } {
  if (!tls.enabled) return { connectionString: url, ssl: undefined };
  if (!tls.ca) {
    return { connectionString: url, ssl: { rejectUnauthorized: tls.rejectUnauthorized } };
  }
  const { serverName } = tls;
  return {
    connectionString: withoutUrlTls(url),
    ssl: {
      rejectUnauthorized: tls.rejectUnauthorized,
      ca: tls.ca,
      ...(serverName
        ? { checkServerIdentity: (_host: string, cert: PeerCertificate) => checkServerName(serverName, cert) }
        : {}),
    },
  };
}

/**
 * Called by Node only after the certificate chain has been verified against the CA.
 * A name containing ':' (e.g. `project:instance`) cannot be a hostname, so it can
 * only appear as the subject common name; every other name uses the normal rules.
 */
function checkServerName(expected: string, cert: PeerCertificate): Error | undefined {
  if (!expected.includes(':')) return checkHostname(expected, cert);
  if (cert.subject?.CN === expected) return undefined;
  return new Error('database certificate does not belong to DATABASE_SSL_SERVER_NAME');
}

/** Drop the URL's TLS settings, refusing any that asked for less or for a different CA. */
function withoutUrlTls(url: string): string {
  const start = url.indexOf('?');
  if (start < 0) return url;
  const kept = url
    .slice(start + 1)
    .split('&')
    .filter((part) => {
      const [entry] = [...new URLSearchParams(part)];
      if (!entry) return false;
      const [key, value] = entry;
      if (!key.startsWith('ssl') && key !== 'uselibpqcompat') return true;
      if (key === 'uselibpqcompat') return false; // only changes what sslmode means
      if (key === 'sslmode' && TLS_MODES.has(value)) return false;
      if (key === 'ssl' && (value === 'true' || value === '1')) return false;
      throw new Error(`'${key}' in the database URL conflicts with DATABASE_SSL_CA`);
    });
  return url.slice(0, start) + (kept.length > 0 ? `?${kept.join('&')}` : '');
}
