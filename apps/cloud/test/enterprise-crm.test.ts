import test from 'node:test';
import assert from 'node:assert/strict';
import { autoRepair, compileSpec, normalizeSpec, validateSpec } from '../src/lib/server/spec';
import { verifyApp } from '../src/lib/server/mosaic-runtime';

const roles = ['rep', 'manager'];
const permissions = {
  read: ['rep', 'manager'],
  create: ['rep', 'manager'],
  update: ['rep', 'manager'],
  delete: ['manager'],
};

const nameField = { name: 'name', label: 'Name', required: true };
const accountRef = {
  name: 'account', label: 'Account', type: 'ref',
  refEntity: 'Account', labelField: 'name', required: true,
};
const contactRef = {
  name: 'contact', label: 'Contact', type: 'ref',
  refEntity: 'Contact', labelField: 'name', required: true,
};
const stages = ['Prospecting', 'Qualification', 'Proposal', 'Won', 'Lost'];

function crmSpec() {
  return normalizeSpec({
    name: 'Mosaic Cloud CRM',
    roles,
    entities: [
      {
        name: 'Lead', label: 'Lead', labelPlural: 'Leads', permissions,
        fields: [
          nameField,
          { name: 'company', label: 'Company', required: true },
          { name: 'email', label: 'Email' },
          { name: 'status', type: 'enum', options: ['New', 'Qualified', 'Closed'] },
        ],
      },
      {
        name: 'Account', label: 'Account', labelPlural: 'Accounts', permissions,
        fields: [nameField, { name: 'industry', label: 'Industry' }],
      },
      {
        name: 'Contact', label: 'Contact', labelPlural: 'Contacts', permissions,
        fields: [nameField, accountRef, { name: 'email', label: 'Email' }],
      },
      {
        name: 'Opportunity', label: 'Opportunity', labelPlural: 'Opportunities',
        permissions,
        fields: [
          nameField, accountRef, contactRef,
          { name: 'stage', label: 'Stage', type: 'enum', options: stages, required: true },
        ],
      },
    ],
    pages: [
      {
        slug: 'pipeline', title: 'Sales Pipeline', route: '/pipeline',
        kind: 'list', entity: 'Opportunity',
        description: 'Review opportunities by account, contact and sales stage.',
        access: 'authenticated', inMenu: true, icon: 'briefcase', roles, sections: [],
      },
    ],
    sampleData: [
      {
        entity: 'Lead',
        records: [
          { name: 'Avery Reed', company: 'Cedar Labs', email: 'avery@example.test', status: 'New' },
          { name: 'Sam Vale', company: 'Pine Works', email: 'sam@example.test', status: 'Qualified' },
        ],
      },
      {
        entity: 'Account',
        records: [{ name: 'Northstar Demo', industry: 'Software' }],
      },
      {
        entity: 'Contact',
        records: [{ name: 'Alex Demo', account: 'Northstar Demo', email: 'alex@example.test' }],
      },
      {
        entity: 'Opportunity',
        records: [
          { name: 'Pilot', account: 'Northstar Demo', contact: 'Alex Demo', stage: 'Qualification' },
          { name: 'Expansion', account: 'Northstar Demo', contact: 'Alex Demo', stage: 'Proposal' },
        ],
      },
    ],
  });
}

test('CRM baseline validates and provides list screens and explicit role permissions', () => {
  const { spec } = autoRepair(crmSpec());
  assert.deepEqual(validateSpec(spec), []);
  const compiled = compileSpec(spec);

  for (const name of ['lead', 'account', 'contact', 'opportunity']) {
    const entity = compiled.entities.find((item) => item.name === name);
    assert.ok(entity, `Missing compiled entity ${name}`);
    assert.deepEqual(entity.permissions, permissions);
    assert.ok(
      spec.pages.some((page) => page.kind === 'list' && page.entity === name),
      `Missing list screen for ${name}`,
    );
  }
});

test('CRM sample opportunities retain stage mappings and related record labels', () => {
  const { spec } = autoRepair(crmSpec());
  const opportunity = spec.entities.find((entity) => entity.name === 'opportunity');
  assert.ok(opportunity);
  const stage = opportunity.fields.find((field) => field.name === 'stage');
  assert.ok(stage);
  assert.equal(stage.type, 'enum');
  assert.deepEqual(stage.options, stages);

  const samples = spec.sampleData?.find((group) => group.entity === 'opportunity');
  assert.ok(samples);
  assert.deepEqual(
    samples.records.map((record) => {
      const values = Object.fromEntries(record.map(({ field, value }) => [field, value]));
      return [values.name, values.stage, values.account, values.contact];
    }),
    [
      ['Pilot', 'Qualification', 'Northstar Demo', 'Alex Demo'],
      ['Expansion', 'Proposal', 'Northstar Demo', 'Alex Demo'],
    ],
  );
});

test('CRM boots on isolated PGlite and passes runtime CRUD verification', async () => {
  const { spec } = autoRepair(crmSpec());
  const errors = await verifyApp(spec, compileSpec(spec));
  assert.deepEqual(errors, [], errors.join('\n'));
});
