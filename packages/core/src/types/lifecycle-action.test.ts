import assert from 'node:assert/strict';
import test from 'node:test';

import type { EntityDef } from './entity.js';
import { validateLifecycleActions, type LifecycleActionDef } from './lifecycle-action.js';

const catalog: EntityDef[] = [
  { name: 'organization', fields: [{ name: 'name', type: 'string', required: true }] },
  { name: 'lead', fields: [
    { name: 'organization', type: 'ref', refEntity: 'organization', required: true },
    { name: 'altOrganization', type: 'ref', refEntity: 'organization', required: true },
    { name: 'state', type: 'enum', required: true, options: ['prospect', 'qualified', 'converted', 'closed'] },
    { name: 'altState', type: 'enum', required: true, options: ['qualified', 'converted'] },
    { name: 'ownerId', type: 'string' },
    { name: 'order', type: 'ref', refEntity: 'purchase_order', required: true },
  ] },
  { name: 'purchase_order', fields: [
    { name: 'organization', type: 'ref', refEntity: 'organization', required: true },
    { name: 'status', type: 'enum', required: true, options: [
      { value: 'approved', label: 'Approved' }, { value: 'partially_received' }, { value: 'received' },
    ] },
  ] },
];

const lead: LifecycleActionDef = {
  id: 'convert-lead', entity: 'lead', stateField: 'state', from: ['qualified'], to: 'converted',
  roles: ['sales-manager'],
  context: { actor: 'authenticated-user', tenant: 'authenticated-tenant', tenantField: 'organization' },
};

test('accepts distinct CRM actions and a procurement action starting from either of two states', () => {
  assert.deepEqual(validateLifecycleActions([
    lead,
    { ...lead, id: 'close-lead', from: ['prospect', 'qualified'], to: 'closed' },
    { ...lead, id: 'finish-receipt', entity: 'purchase_order', stateField: 'status',
      from: ['approved', 'partially_received'], to: 'received', roles: ['warehouse'] },
  ], catalog, 'organization'), []);
  assert.deepEqual(validateLifecycleActions([], catalog, 'organization'), []);
});

test('rejects malformed lists, shapes, roles, and action IDs instead of treating them as defaults', () => {
  assert.match(validateLifecycleActions(null, catalog, 'organization').join(' '), /expected a list/i);
  assert.match(validateLifecycleActions([null, { ...lead, handler: 'untrusted' }], catalog, 'organization').join(' '), /expected exactly/);
  for (const id of ['Convert-Lead', 'convert/lead', 'convert--lead', 'a'.repeat(64)]) {
    assert.match(validateLifecycleActions([{ ...lead, id }], catalog, 'organization').join(' '), /kebab-case/);
  }
  for (const roles of [[], ['*'], ['sales-manager', 'sales-manager']]) {
    assert.match(validateLifecycleActions([{ ...lead, roles }], catalog, 'organization').join(' '), /named roles/);
  }
});

test('requires explicit trusted identity sources and a valid tenant reference', () => {
  for (const context of [
    { ...lead.context, actor: 'input' },
    { ...lead.context, tenant: 'payload' },
    { ...lead.context, actorId: 'payload.user' },
    { tenantField: 'organization' },
  ]) {
    assert.match(validateLifecycleActions([{ ...lead, context }], catalog, 'organization').join(' '), /authenticated server context/);
  }
  assert.match(
    validateLifecycleActions([{ ...lead, context: { ...lead.context, tenantField: 'ownerId' } }], catalog, 'organization').join(' '),
    /required non-system reference/,
  );
  assert.match(
    validateLifecycleActions([{ ...lead, context: { ...lead.context, tenantField: 'order' } }], catalog, 'organization').join(' '),
    /reference to the trusted tenant entity/,
  );
  assert.match(validateLifecycleActions([lead], catalog, 'unknown').join(' '), /trusted tenant entity from the catalog/);
});

test('rejects impossible states, labels substituted for enum values, and no-op transitions', () => {
  for (const from of [[], ['qualified', 'qualified'], new Array(1), new Array(10_000_000)]) {
    assert.match(validateLifecycleActions([{ ...lead, from }], catalog, 'organization').join(' '), /distinct source states/);
  }
  assert.match(validateLifecycleActions([{ ...lead, to: 'qualified' }], catalog, 'organization').join(' '), /must change/);
  assert.match(validateLifecycleActions([{ ...lead, to: 'Converted' }], catalog, 'organization').join(' '), /must be declared/);
  assert.match(validateLifecycleActions([{ ...lead, entity: 'missing' }], catalog, 'organization').join(' '), /existing entity/);
  assert.match(validateLifecycleActions([{ ...lead, stateField: 'ownerId' }], catalog, 'organization').join(' '), /required non-system enum/);
});

test('rejects duplicate IDs, repeated edges, and competing state or tenant fields', () => {
  assert.match(validateLifecycleActions([lead, { ...lead, to: 'closed' }], catalog, 'organization').join(' '), /duplicate action identifier/);
  assert.match(validateLifecycleActions([lead, { ...lead, id: 'convert-lead-again' }], catalog, 'organization').join(' '), /duplicate transition/);
  assert.match(validateLifecycleActions([lead, { ...lead, id: 'convert-alt-lead', stateField: 'altState' }], catalog, 'organization').join(' '), /same state and tenant fields/);
  assert.match(validateLifecycleActions([lead, { ...lead, id: 'convert-alt-lead', context: { ...lead.context, tenantField: 'altOrganization' } }], catalog, 'organization').join(' '), /same state and tenant fields/);
});
