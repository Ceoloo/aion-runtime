/**
 * Shared records for the Workspace's CRM, Calendars and Conversations.
 *
 *   GET  /v1/crm/records[?since=<v>]                 what this person may see, or what changed since v
 *   GET  /v1/crm/records?version=<v>&after=<cursor>  the next page of the same read
 *   POST /v1/crm/changes  {version, changes}         all or none
 *
 * Records only: nothing here sends a message, invites anyone or takes a payment.
 * PostgreSQL makes the access decision (aion-data 0026); this module supplies the
 * authenticated principal and refuses everything that is not a signed-in operator.
 * Record contents are never logged.
 */
import { CrmRefusedError, type CrmChange, type CrmKind, type DataLayer } from '@aion/data';
import type { AuthMode, Principal } from '../auth/types.js';
import type { Logger } from '../logger.js';
import { currentTenantId } from '../tenant-context.js';

export interface CrmRecordsResponse { status: number; body: unknown }
export const CRM_MAX_BODY_BYTES = 4_000_000;
const PAGE = 1000, MAX_CHANGES = 2000;
const error = (status: number, code: string, message: string): CrmRecordsResponse => ({ status, body: { error: code, message } });
const REFUSED = {
  forbidden: () => error(403, 'crm_forbidden', 'you do not have access to that part of the CRM'),
  stale: () => error(409, 'crm_stale', 'the records changed since they were read'),
  in_use: () => error(409, 'crm_in_use', 'something this needs is gone, or something you are removing is still used'),
};

// ── Input checks. The same shapes the apps use, and stricter on anything that
//    could stop another device from opening the records. ─────────────────────
type Check = (v: unknown) => boolean;
type Shape = Record<string, Check>;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const shaped = (v: unknown, shape: Shape): v is Record<string, unknown> =>
  isObject(v) && Object.keys(v).length === Object.keys(shape).length && Object.entries(shape).every(([k, ok]) => Object.hasOwn(v, k) && ok(v[k]));
const upTo = (max: number): Check => (v) => typeof v === 'string' && v.length <= max && !v.includes('\0') && !/[\uD800-\uDFFF]/u.test(v);
const line = upTo(1000), text = upTo(20_000);
const named: Check = (v) => line(v) && (v as string).trim() !== '';
const id: Check = (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v);
const maybe = (ok: Check): Check => (v) => v === null || ok(v);
const whole = (min: number, max: number): Check => (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const count = whole(0, Number.MAX_SAFE_INTEGER);
const flag: Check = (v) => typeof v === 'boolean';
const oneOf = (...list: string[]): Check => (v) => typeof v === 'string' && list.includes(v);
const list = (max: number, ok: Check): Check => (v) => Array.isArray(v) && v.length <= max && v.every(ok);
const day: Check = (v) => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
};
const dayOrNone: Check = (v) => v === '' || day(v);
const instant: Check = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;
const zone: Check = (v) => { if (!named(v)) return false; try { new Intl.DateTimeFormat('en-US', { timeZone: v as string }); return true; } catch { return false; } };
const web: Check = (v) => { if (!line(v)) return false; try { return ['http:', 'https:'].includes(new URL(v as string).protocol); } catch { return false; } };
const fields: Check = (v) => isObject(v) && Object.keys(v).length <= 200 && Object.entries(v).every(([k, x]) => id(k) && line(x));
const minute = whole(0, 1440);
const hours: Check = (v) => Array.isArray(v) && v.length === 7 && v.every(list(20, (h) => shaped(h, { from: minute, to: minute }) && (h.from as number) < (h.to as number)));
const channel = oneOf('SMS', 'Email', 'AION Network', 'Instagram', 'Facebook', 'WhatsApp');
const ends = (ok: Check): Check => (v) => ok(v) && Date.parse((v as { end: string }).end) > Date.parse((v as { start: string }).start);

const STAGE: Shape = { id, name: named, chance: whole(0, 100) };
const FIELDS: Record<CrmKind, Shape> = {
  settings: { business: named, signature: text, channel, reopen: flag, assignOwner: flag, lostReasons: list(100, named) },
  members: { name: named, email: line, role: oneOf('Admin', 'Member'), zone, hours, off: list(500, (o) => shaped(o, { from: day, to: day })) },
  pipelines: { name: named, stages: (v) => list(50, (s) => shaped(s, STAGE))(v) && (v as unknown[]).length > 0 && new Set((v as { id: string }[]).map((s) => s.id)).size === (v as unknown[]).length },
  fieldDefs: { on: id, label: named, type: oneOf('Text', 'Number', 'Date', 'Choice', 'Yes or no'), options: list(500, named) },
  values: { key: named, label: named, value: line },
  objectTypes: { one: named, many: named },
  rules: { event: named, points: whole(-100, 100), days: whole(0, 3650) },
  calendars: {
    name: named, kind: oneOf('Meeting', 'Service', 'Rental'), about: text, minutes: whole(5, 1440), step: whole(5, 1440), buffer: whole(0, 1440), notice: whole(0, 8760), horizon: whole(1, 365),
    assign: oneOf('Whoever is free', 'Everyone together'), memberIds: list(200, id), units: whole(1, 10_000), byDay: flag, hours, place: line, price: count, slug: line, confirm: flag, active: flag,
  },
  companies: { name: named, website: line, phone: line, city: line, fields },
  contacts: { first: line, last: line, email: line, phone: line, companyId: maybe(id), ownerId: maybe(id), tags: list(200, named), source: line, created: instant, optOut: list(10, named), fields },
  threads: { contactId: id, unread: flag, starred: flag, open: flag, ownerId: maybe(id) },
  deals: {
    name: named, contactId: maybe(id), pipelineId: id, stageId: id, value: count, state: oneOf('Open', 'Won', 'Lost', 'Abandoned'), ownerId: maybe(id), close: dayOrNone, created: instant, moved: instant, lostReason: line, fields,
  },
  tasks: { title: named, due: dayOrNone, done: flag, contactId: maybe(id), ownerId: maybe(id), note: text },
  notes: { contactId: id, text, at: instant, by: maybe(id) },
  objects: { typeId: id, name: named, contactId: maybe(id), fields },
  bookings: {
    calendarId: id, contactId: maybe(id), title: line, start: instant, end: instant, memberIds: list(200, id), state: oneOf('Requested', 'Confirmed', 'Showed', 'No-show', 'Cancelled'), note: text, created: instant,
  },
  messages: { threadId: id, channel, way: oneOf('In', 'Out', 'Note'), text, subject: line, at: instant, by: maybe(id), state: oneOf('Received', 'Not sent', 'Sent by hand', 'Note') },
  manual: { kind: oneOf('Call', 'SMS', 'Email'), contactId: id, text, due: day, ownerId: maybe(id), state: oneOf('To do', 'Done', 'Skipped'), doneAt: (v) => v === '' || instant(v) },
  clicks: { linkId: id, contactId: id, at: instant },
  lists: { name: named, match: oneOf('all', 'any'), filters: list(100, (f) => shaped(f, { field: named, op: named, value: line })) },
  runs: { at: instant, by: maybe(id), what: line, on: line, count },
  snippets: { name: named, channel: oneOf('Any', 'SMS', 'Email'), subject: line, text },
  links: { name: named, url: web, tag: line },
  rooms: { name: named },
  chats: { roomId: id, by: id, text, at: instant, contactId: maybe(id) },
};
const fits = (kind: CrmKind, v: unknown): boolean => (kind === 'bookings' ? ends((x) => shaped(x, FIELDS.bookings))(v) : shaped(v, FIELDS[kind]));

const isChange = (v: unknown): v is CrmChange => {
  if (!isObject(v) || typeof v.kind !== 'string' || !Object.hasOwn(FIELDS, v.kind) || !id(v.id) || Object.keys(v).length !== 4 || (v.kind === 'settings') !== (v.id === 'main')) return false;
  if (Object.hasOwn(v, 'remove')) return v.remove === true && whole(1, 2 ** 31 - 1)(v.revision) && v.kind !== 'settings';
  return whole(0, 2 ** 31 - 1)(v.revision) && fits(v.kind as CrmKind, v.body);
};
const changeList: Check = (v) => list(MAX_CHANGES, isChange)(v) && (v as unknown[]).length > 0 && new Set((v as CrmChange[]).map((c) => `${c.kind}/${c.id}`)).size === (v as unknown[]).length;
/** Undefined when it is missing, null when it is there and wrong. */
const asked = (at: URL, name: string): number | null | undefined => {
  const v = at.searchParams.get(name);
  return v === null ? undefined : /^\d{1,15}$/.test(v) ? Number(v) : null;
};

export class CrmRecordsGateway {
  constructor(private readonly data: DataLayer) {}

  async handle(method: string, url: string, principal: Principal | null, logger: Logger, readBody: () => Promise<unknown>): Promise<CrmRecordsResponse> {
    const tenant = currentTenantId();
    // People only: agent and service credentials cannot read or change customers.
    if (!principal || principal.kind !== 'operator' || !principal.roles.includes('invoke') || !tenant) return REFUSED.forbidden();
    const at = new URL(url, 'http://runtime.invalid'), route = `${method} ${at.pathname}`, who = principal.principalId;
    try {
      switch (route) {
        case 'GET /v1/crm/records': {
          const since = asked(at, 'since'), version = asked(at, 'version'), after = at.searchParams.get('after') ?? undefined;
          if (since === null || version === null || (after !== undefined && (version === undefined || !/^[A-Za-z]{1,20}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(after)))) break;
          const page = await this.data.transaction((tx) => tx.crm.read(who, { limit: PAGE, ...(since === undefined ? {} : { since }), ...(version === undefined ? {} : { version }), ...(after === undefined ? {} : { after }) }));
          return page ? { status: 200, body: page } : REFUSED.forbidden();
        }
        case 'POST /v1/crm/changes': {
          const body = await readBody();
          if (!shaped(body, { version: count, changes: changeList })) break;
          const changes = body.changes as CrmChange[];
          const saved = await this.data.transaction((tx) => tx.crm.save(who, body.version as number, changes));
          logger.info('crm_saved', { operation: route, principal_id: who, tenant_id: tenant, changes: changes.length });
          return { status: 200, body: saved };
        }
        default: return error(404, 'crm_route_not_found', 'no such CRM route');
      }
      return error(400, 'crm_invalid', 'something in that request is not valid');
    } catch (err) {
      if (err instanceof CrmRefusedError) return REFUSED[err.reason]();
      if (err instanceof SyntaxError || (err as Error)?.name === 'GatewayBodyTooLargeError') throw err; // 400 and 413, decided by the gateway
      // The database error may quote record contents, so only its kind is logged.
      logger.error('crm_unavailable', { operation: route, code: (err as { code?: string })?.code ?? 'unknown' });
      return error(503, 'crm_unavailable', 'the records could not be reached; a save may or may not have happened');
    }
  }
}
export function createCrmRecordsGateway(data: DataLayer, authMode: AuthMode): CrmRecordsGateway {
  if (authMode !== 'required' || typeof (data as Partial<DataLayer>).crm?.read !== 'function') throw new Error('CRM records need required sign-in and a Data version with CRM records');
  return new CrmRecordsGateway(data);
}
/** The whole prefix is reserved, so nothing under it falls through when it is off. */
export const isCrmRecordsRoute = (path: string): boolean => path === '/v1/crm' || path.startsWith('/v1/crm/');
