/** Declarative record lifecycle metadata; no runtime privileges or writes are granted here. */
import { enumOptions, isValidEntityName, isValidFieldName, type EntityDef } from './entity.js';

export interface LifecycleActionDef {
  /** Stable, manifest-wide identifier, independent of display text. */
  id: string;
  entity: string;
  stateField: string;
  from: readonly string[];
  to: string;
  roles: readonly string[];
  /** Resolve identities on the server from an authenticated actor and trusted tenant context. */
  context: {
    actor: 'authenticated-user';
    tenant: 'authenticated-tenant';
    tenantField: string;
  };
}

const ACTION_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const ROLE_ID = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

function record(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function shape(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function state(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && value === value.trim()
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function distinctList(value: unknown, accept: (item: unknown) => boolean): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 32
    && Array.from(value).every(accept) && new Set(value).size === value.length;
}

/**
 * Validate a JSON-compatible action manifest against an already validated entity catalog.
 * The caller supplies the trusted tenant entity independently of the action metadata.
 * This is structural validation only: an executor must separately enforce runtime access,
 * tenant scope, state guards, writes, and audit inside its transaction.
 */
export function validateLifecycleActions(value: unknown, entities: readonly EntityDef[], trustedTenant: string): string[] {
  if (!Array.isArray(value) || value.length > 100) return ['Expected a list of at most 100 lifecycle actions.'];
  const errors: string[] = [];
  const index = new Map(entities.map((entity) => [entity.name, entity]));
  if (!isValidEntityName(trustedTenant) || !index.has(trustedTenant)) return ['Expected a trusted tenant entity from the catalog.'];
  const ids = new Set<string>();
  const scopeByEntity = new Map<string, string>();
  const edges = new Set<string>();

  for (const [i, action] of value.entries()) {
    const at = `actions[${i}]`;
    const start = errors.length;
    if (!record(action) || !shape(action, ['id', 'entity', 'stateField', 'from', 'to', 'roles', 'context'])) {
      errors.push(`${at}: expected exactly id, entity, stateField, from, to, roles, and context.`);
      continue;
    }

    const { id, entity, stateField, from, to, roles, context } = action;
    if (typeof id !== 'string' || id.length > 63 || !ACTION_ID.test(id)) {
      errors.push(`${at}.id: expected a lower-kebab-case identifier of up to 63 characters.`);
    } else {
      if (ids.has(id)) errors.push(`${at}.id: duplicate action identifier "${id}".`);
      ids.add(id);
    }

    const definition = typeof entity === 'string' && isValidEntityName(entity) ? index.get(entity) : undefined;
    if (!definition) errors.push(`${at}.entity: expected an existing entity identifier.`);

    const status = typeof stateField === 'string' && isValidFieldName(stateField)
      ? definition?.fields.find((field) => field.name === stateField) : undefined;
    const options = status?.type === 'enum' ? enumOptions(status).map(({ value }) => value) : [];
    if (!status?.required || status.system || options.length < 2 || !options.every(state)
      || new Set(options).size !== options.length) {
      errors.push(`${at}.stateField: expected a required non-system enum field with distinct states.`);
    }

    const validFrom = distinctList(from, state);
    const validTo = state(to);
    if (!validFrom) errors.push(`${at}.from: expected one to 32 distinct source states.`);
    if (!validTo) errors.push(`${at}.to: expected a destination state.`);
    if (validFrom && validTo) {
      if (from.includes(to)) errors.push(`${at}: a transition must change the state.`);
      if (options.length && ![...from, to].every((item) => options.includes(item))) {
        errors.push(`${at}: all transition states must be declared on stateField.`);
      }
    }

    if (!distinctList(roles, (role) => typeof role === 'string' && role.length <= 63 && ROLE_ID.test(role))) {
      errors.push(`${at}.roles: expected one to 32 distinct named roles; wildcards are not supported.`);
    }

    if (!record(context) || !shape(context, ['actor', 'tenant', 'tenantField'])
      || context.actor !== 'authenticated-user' || context.tenant !== 'authenticated-tenant') {
      errors.push(`${at}.context: actor and tenant must come from authenticated server context.`);
      continue;
    }
    const tenantField = typeof context.tenantField === 'string' && isValidFieldName(context.tenantField)
      ? definition?.fields.find((field) => field.name === context.tenantField) : undefined;
    if (!tenantField?.required || tenantField.system || tenantField.type !== 'ref'
      || tenantField.refEntity !== trustedTenant) {
      errors.push(`${at}.context.tenantField: expected a required non-system reference to the trusted tenant entity.`);
    }

    if (errors.length !== start || !definition || !status || !tenantField || !validFrom || !validTo) continue;
    const scope = JSON.stringify([status.name, tenantField.name]);
    const existingScope = scopeByEntity.get(definition.name);
    if (existingScope !== undefined && existingScope !== scope) {
      errors.push(`${at}: actions for one entity must share the same state and tenant fields.`);
      continue;
    }
    scopeByEntity.set(definition.name, scope);
    for (const origin of from) {
      const edge = JSON.stringify([definition.name, origin, to]);
      if (edges.has(edge)) errors.push(`${at}: duplicate transition "${origin}" to "${to}" for "${definition.name}".`);
      edges.add(edge);
    }
  }
  return errors;
}
