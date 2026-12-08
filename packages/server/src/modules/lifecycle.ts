/** Explicit, server-configured transitions for tenant-scoped workflow records. */
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { validateLifecycleActions, type LifecycleActionDef, type EntityDef } from '@mosaic-apps/core';
import { ident, type Db } from '../db/driver.js';
import { listEntities } from '../entities/registry.js';
import { canAccessEntity } from './rbac.js';
import type { AuthEnv, AuthUser } from './auth.js';
import { fail, HttpError, ok, readJson } from './http.js';

export interface LifecycleConfig {
  tenantEntity: string;
  actions: readonly LifecycleActionDef[];
  /** Resolve current membership and tenant-local roles using trusted server data, never request data. */
  resolveMembership: (tx: Db, actorId: string) => Promise<{ tenantId: string; roles: readonly string[] } | null>;
}

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// Stable audit PK for one actor + tenant + action + record + client request.
// Unlike a second ledger, the receipt and the audit event cannot diverge.
function receiptId(parts: string[]): string {
  const hex = createHash('sha256').update(JSON.stringify(['mosaic.lifecycle.v1', ...parts])).digest('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), '8' + hex.slice(13, 16), 'a' + hex.slice(17, 20), hex.slice(20, 32)].join('-');
}

/** Lock identity and effective global grants until the write and audit commit. */
async function currentActor(tx: Db, id: string): Promise<AuthUser> {
  const { rows: [account] } = await tx.query<Pick<AuthUser, 'id' | 'email' | 'name' | 'roles'>>(
    'SELECT id, email, name, roles FROM mosaic_users WHERE id = $1 AND NOT disabled FOR SHARE', [id],
  );
  if (!account) throw new HttpError(401, 'Authentication required', 'UNAUTHENTICATED');
  // Only existing role rows count; deleting a role must also invalidate its name on a user.
  const { rows: grants } = await tx.query<{ name: string; permissions: string[] }>(
    'SELECT name, permissions FROM mosaic_roles WHERE name = ANY($1::text[]) ORDER BY name FOR SHARE', [account.roles],
  );
  return { ...account, roles: grants.map((g) => g.name), permissions: [...new Set(grants.flatMap((g) => g.permissions))] };
}

export async function prepareLifecycle(db: Db, config: LifecycleConfig) {
  const { tenantEntity, resolveMembership } = config;
  const actions = structuredClone(config.actions);
  const catalog = (await listEntities(db)).map((row) => row.definition);
  const errors = validateLifecycleActions(actions, catalog, tenantEntity);
  if (typeof resolveMembership !== 'function' || errors.length) {
    throw new Error('Invalid lifecycle configuration: ' + (errors.join('; ') || 'resolveMembership is required'));
  }
  const byId = new Map(actions.map((def) => [def.id, def]));
  const entities = new Set([tenantEntity, ...actions.map((def) => def.entity)]);
  const app = new Hono<AuthEnv>();
  app.post('/:action/:record', async (c) => {
    const actorId = c.get('user')?.id;
    if (!actorId) return fail(c, 401, 'Authentication required', 'UNAUTHENTICATED');
    const action = byId.get(c.req.param('action'));
    const record = c.req.param('record').toLowerCase();
    if (!action || !uuid.test(record)) return fail(c, 404, 'Action or record not found', 'NOT_FOUND');
    // Require JSON; no generic field writes, actor/role/tenant overrides, or form POSTs.
    if (c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return fail(c, 400, 'Expected a JSON requestId', 'BAD_INPUT');
    }
    const input = await readJson<{ requestId?: unknown } | null>(c);
    if (!input || Object.keys(input).length !== 1 || typeof input.requestId !== 'string' || !uuid.test(input.requestId)) {
      return fail(c, 400, 'Provide only a UUID requestId', 'BAD_INPUT');
    }
    const requestId = input.requestId.toLowerCase();
    const result = await db.tx(async (tx) => {
      // Middleware establishes identity only; never authorize a write using its pre-transaction snapshot.
      const user = await currentActor(tx, actorId);
      const membership = await resolveMembership(tx, user.id);
      if (!membership || !uuid.test(membership.tenantId) || !action.roles.some((role) => membership.roles.includes(role))) {
        throw new HttpError(403, 'Workflow role required', 'FORBIDDEN');
      }
      const { rows } = await tx.query<{ definition: EntityDef }>(
        'SELECT definition FROM mosaic_entities WHERE name = ANY($1::text[]) ORDER BY name FOR SHARE',
        [[action.entity, tenantEntity]],
      );
      // Fail closed if an administrator changes the live enum/reference or update permission.
      const definitions = rows.map((r) => r.definition);
      const entity = definitions.find((def) => def.name === action.entity);
      if (!entity || validateLifecycleActions([action], definitions, tenantEntity).length) {
        throw new HttpError(409, 'Workflow metadata has changed', 'WORKFLOW_CONFIG');
      }
      if (!canAccessEntity(user, entity, 'read') || !canAccessEntity(user, entity, 'update')) {
        throw new HttpError(403, 'Read and update permissions required', 'FORBIDDEN');
      }
      const tenant = membership.tenantId.toLowerCase();
      const table = ident(action.entity), state = ident(action.stateField), owner = ident(action.context.tenantField);
      const scope = `"id" = $1 AND ${owner} = $2${entity.softDelete ? ' AND "deletedAt" IS NULL' : ''}`;
      const { rows: [row] } = await tx.query<{ current_state: string }>(
        `SELECT ${state} AS current_state FROM ${table} WHERE ${scope} FOR UPDATE`, [record, tenant],
      );
      if (!row) throw new HttpError(404, 'Action or record not found', 'NOT_FOUND');
      const receipt = receiptId([user.id, tenant, action.id, action.entity, record, requestId]);
      const { rows: [prior] } = await tx.query<{ changes: Record<string, { from: string; to: string }> }>(
        'SELECT changes FROM mosaic_audit_log WHERE id = $1 AND entity = $2 AND record_id = $3 AND user_id = $4 AND action = $5',
        [receipt, action.entity, record, user.id, 'workflow:' + action.id],
      );
      if (prior) return { record, action: action.id, ...prior.changes[action.stateField], replayed: true };
      const from = row.current_state;
      if (!action.from.includes(from)) throw new HttpError(409, 'Action not allowed from current state', 'INVALID_TRANSITION');
      const time = entity.timestamps !== false ? ', "updatedAt" = now()' : '';
      await tx.query(`UPDATE ${table} SET ${state} = $3${time} WHERE ${scope}`, [record, tenant, action.to]);
      await tx.query(
        'INSERT INTO mosaic_audit_log (id,action,entity,record_id,changes,user_id,user_email) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7)',
        [receipt, 'workflow:' + action.id, action.entity, record, JSON.stringify({ [action.stateField]: { from, to: action.to } }), user.id, user.email],
      ).catch(() => {
        // Driver errors can contain audit values. Roll back without logging them.
        throw new HttpError(500, 'Workflow audit unavailable', 'WORKFLOW_AUDIT_FAILED');
      });
      return { record, action: action.id, from, to: action.to, replayed: false };
    });
    return ok(c, result);
  });
  return { app, entities };
}
