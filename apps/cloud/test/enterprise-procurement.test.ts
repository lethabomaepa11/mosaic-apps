import assert from 'node:assert/strict';
import test from 'node:test';
import { autoRepair, compileSpec, normalizeSpec, validateSpec } from '../src/lib/server/spec';
import { verifyApp } from '../src/lib/server/mosaic-runtime';

const roles = ['requester', 'approver', 'warehouse'];
const name = { name: 'name', type: 'string', required: true };
const reference = (name: string, refEntity: string) => ({ name, type: 'ref', refEntity, required: true });
const count = (name: string) => ({ name, type: 'int', required: true });
const state = { name: 'status', type: 'enum', options: ['Draft', 'Submitted', 'Approved', 'Rejected'], required: true };
const permissions = (create: string[], update: string[], read = roles) => ({ read, create, update, delete: ['admin'] });
const procurement = autoRepair(normalizeSpec({
  name: 'Northwind Procurement and Receiving',
  roles,
  allowRegistration: false,
  entities: [
    { name: 'vendor', label: 'Vendor', labelPlural: 'Vendors', labelField: 'name',
      permissions: permissions(['approver'], ['approver']), fields: [name] },
    { name: 'stock_item', label: 'Stock item', labelPlural: 'Stock items', labelField: 'name',
      permissions: permissions(['warehouse'], ['warehouse']), fields: [name, count('onHand')] },
    { name: 'purchase_request', label: 'Purchase request', labelPlural: 'Purchase requests', labelField: 'name',
      permissions: permissions(['requester'], ['approver'], ['requester', 'approver']), fields: [name, reference('item', 'stock_item'), count('quantity'), state] },
    { name: 'purchase_order', label: 'Purchase order', labelPlural: 'Purchase orders', labelField: 'name',
      permissions: permissions(['approver'], ['approver'], ['approver', 'warehouse']), fields: [name, reference('request', 'purchase_request'), reference('vendor', 'vendor'), reference('item', 'stock_item'), count('quantity')] },
    { name: 'goods_receipt', label: 'Goods receipt', labelPlural: 'Goods receipts', labelField: 'name',
      permissions: permissions(['warehouse'], ['warehouse'], ['approver', 'warehouse']), fields: [name, reference('order', 'purchase_order'), count('receivedQuantity')] },
  ],
  pages: [{
    slug: 'receiving', title: 'Warehouse receiving', route: '/receiving', kind: 'dashboard',
    access: 'authenticated', inMenu: true, roles: ['warehouse'],
    sections: [
      { kind: 'records', title: 'Purchase orders to receive', entity: 'purchase_order' },
      { kind: 'records', title: 'Recorded receipts', entity: 'goods_receipt' },
    ],
  }],
  sampleData: [
    { entity: 'vendor', records: [{ name: 'Example Industrial Supplies' }] },
    { entity: 'stock_item', records: [{ name: 'Packing carton', onHand: 36 }] },
    { entity: 'purchase_request', records: [{ name: 'REQ-DEMO-01', item: 'Packing carton', quantity: 100, status: 'Approved' }] },
    { entity: 'purchase_order', records: [{ name: 'PO-DEMO-01', request: 'REQ-DEMO-01', vendor: 'Example Industrial Supplies', item: 'Packing carton', quantity: 100 }] },
    { entity: 'goods_receipt', records: [
      { name: 'GR-DEMO-01', order: 'PO-DEMO-01', receivedQuantity: 25 },
      { name: 'GR-DEMO-02', order: 'PO-DEMO-01', receivedQuantity: 35 },
    ] },
  ],
})).spec;

test('procurement models linked orders and multiple partial receipts with role-specific screens', () => {
  assert.deepEqual(validateSpec(procurement), []);
  const app = compileSpec(procurement);
  const byName = (name: string) => app.entities.find((entity) => entity.name === name);
  const receiving = app.pages.find((page) => page.route === '/receiving');
  assert.equal(receiving?.settings?.requiresAuth, true);
  assert.deepEqual(receiving?.settings?.roles, ['warehouse']);
  assert.deepEqual(receiving?.root.children?.filter((node) => node.type === 'entityTable').map((node) => node.props?.entity), ['purchase_order', 'goods_receipt']);
  assert.deepEqual(byName('purchase_request')?.permissions?.update, ['approver']);
  assert.deepEqual(byName('goods_receipt')?.permissions?.create, ['warehouse']);
  assert.equal(byName('goods_receipt')?.fields.find((field) => field.name === 'order')?.refEntity, 'purchase_order');

  const records = (entity: string) => procurement.sampleData.find((group) => group.entity === entity)!.records
    .map((record) => Object.fromEntries(record.map(({ field, value }) => [field, value])));
  const [order] = records('purchase_order');
  const receipts = records('goods_receipt');
  assert.deepEqual(receipts.map((receipt) => receipt.order), [order!.name, order!.name]);
  assert.equal(Number(order!.quantity) - receipts.reduce((sum, receipt) => sum + Number(receipt.receivedQuantity), 0), 40);
});

test('procurement starter data and references survive isolated database CRUD', async () => {
  assert.deepEqual(await verifyApp(procurement, compileSpec(procurement)), []);
});

// This fixture does not exercise transactional approvals, over-receipt rejection,
// idempotent stock movements, cross-user scoping, or the audit trail. Those are v1 gates.
