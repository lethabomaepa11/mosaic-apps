import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EntityDef, LifecycleActionDef } from '@mosaic-apps/core';
import { createMosaicServer, type MosaicServer } from '../app.js';
import { applyPlan } from '../migrate/runner.js';
import { hashPassword } from './auth.js';

const defs: EntityDef[] = [
  { name: 'org', fields: [{ name: 'name', type: 'string' }] },
  {
    name: 'request', softDelete: true, fields: [
      { name: 'state', type: 'enum', options: ['pending', 'approved', 'rejected'], required: true },
      { name: 'tenantId', type: 'ref', refEntity: 'org', required: true },
    ], permissions: { update: ['operator'] }
  },
  { name: 'ticket', fields: [{ name: 'requestId', type: 'ref', refEntity: 'request' }] },
];
const actions: LifecycleActionDef[] = ['approve', 'reject'].map((id) => ({
  id, entity: 'request', stateField: 'state', from: ['pending'], to: id === 'approve' ? 'approved' : 'rejected',
  roles: ['reviewer'], context: { actor: 'authenticated-user', tenant: 'authenticated-tenant', tenantField: 'tenantId' },
}));
const dir = await mkdtemp(join(tmpdir(), 'mosaic-lifecycle-'));
const primary = randomUUID(), secondary = randomUUID();
const password = 'synthetic-test-password';
const sessions = new Map<string, string>();
let srv: MosaicServer;
before(async () => {
  await Promise.all(defs.map((def) => writeFile(join(dir, def.name + '.entity.json'), JSON.stringify(def))));
  srv = await createMosaicServer({
    databaseUrl: process.env.GITHUB_ACTIONS === 'true' && process.env.MOSAIC_WORKFLOW_TEST_PG === '1'
      ? 'postgres://mosaic:mosaic@127.0.0.1:5432/mosaic_workflow_test' : 'pglite://memory', entitiesDir: dir, auth: { jwtSecret: 'local-test-secret' },
    lifecycle: {
      tenantEntity: 'org', actions, resolveMembership: async (tx, actor) => {
        const { rows: [membership] } = await tx.query<{ tenantId: string; roles: string[] }>(
          'SELECT tenant_id AS "tenantId", roles FROM test_memberships WHERE user_id=$1 FOR SHARE', [actor]);
        return membership ?? null;
      }
    },
  });
  await applyPlan(srv.db);
  await srv.db.query('INSERT INTO org(id,name) VALUES ($1,$3),($2,$4)', [primary, secondary, 'North', 'South']);
  await srv.db.query('CREATE TABLE test_memberships (user_id uuid PRIMARY KEY, tenant_id uuid NOT NULL, roles text[] NOT NULL)');
  // Two different authorization paths: a named role and an explicit entity grant.
  await srv.db.query("INSERT INTO mosaic_roles(name,permissions) VALUES ('operator','{}'),('delegate',ARRAY['entity:request:update'])");
  const hash = hashPassword(password);
  for (const [name, role, tenant, reviewer] of [
    ['primary', 'operator', primary, true], ['secondary', 'operator', secondary, true],
    ['grantonly', 'delegate', primary, true], ['denied', 'operator', primary, false], ['noentity', 'viewer', primary, true], ['nomember', 'operator', null, false],
  ] as const) {
    const id = randomUUID(), email = name + '@example.test';
    await srv.db.query('INSERT INTO mosaic_users(id,name,email,password_hash,roles) VALUES ($1,$2,$3,$4,$5)', [id, name, email, hash, [role]]);
    if (tenant) await srv.db.query('INSERT INTO test_memberships VALUES ($1,$2,$3)', [id, tenant, reviewer ? ['reviewer'] : ['viewer']]);
    const res = await srv.app.request('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
    assert.equal(res.status, 200);
    const token = (await res.json() as { data: { token: string } }).data.token;
    assert.ok(token);
    sessions.set(name, token);
  }
});
after(async () => { await srv?.close(); await rm(dir, { recursive: true, force: true }); });
function call(path: string, actor: string, method = 'GET', data?: unknown) {
  return srv.app.request(path, { method, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + (sessions.get(actor) ?? '') }, body: data === undefined ? undefined : JSON.stringify(data) });
}
async function seed(tenant = primary, deleted = false) {
  const id = randomUUID();
  await srv.db.query('INSERT INTO request(id,state,"tenantId","deletedAt") VALUES ($1,$2,$3,$4)', [id, 'pending', tenant, deleted ? new Date() : null]);
  return id;
}
function transition(id: string, action: string, actor = 'primary', requestId: string = randomUUID()) {
  return call('/api/lifecycle/' + action + '/' + id, actor, 'POST', { requestId });
}
async function outcome(id: string) {
  const { rows: [record] } = await srv.db.query('SELECT state FROM request WHERE id=$1', [id]);
  const { rows } = await srv.db.query('SELECT action,changes,user_email FROM mosaic_audit_log WHERE record_id=$1', [id]);
  return { state: record!.state, audit: rows };
}

test('atomic approve, repeat original receipt, reject competing edge and audit once', async () => {
  const id = await seed(), key = randomUUID();
  const responses = await Promise.all([transition(id, 'approve', 'primary', key), transition(id, 'approve', 'primary', key)]);
  const receipts = await Promise.all(responses.map(async r => { assert.equal(r.status, 200); return (await r.json() as { data: { from: string; to: string; replayed: boolean } }).data; }));
  assert.deepEqual(receipts.map(r => r.replayed).sort(), [false, true]);
  assert.ok(receipts.every(r => r.from === 'pending' && r.to === 'approved'));
  assert.equal((await transition(id, 'reject')).status, 409);
  assert.equal((await transition(id, 'approve')).status, 409);
  assert.deepEqual(await outcome(id), { state: 'approved', audit: [{ action: 'workflow:approve', changes: { state: { from: 'pending', to: 'approved' } }, user_email: 'primary@example.test' }] });
  const other = await seed();
  assert.equal((await transition(other, 'reject')).status, 200);
  assert.equal((await outcome(other)).state, 'rejected');
});
test('tenant, role, entity update, soft deletion and authenticated identity are enforced', async () => {
  const id = await seed();
  for (const [actor, status] of [['unsigned', 401], ['denied', 403], ['nomember', 403], ['noentity', 403], ['secondary', 404]] as const) {
    assert.equal((await transition(id, 'approve', actor)).status, status, actor);
  }
  assert.equal((await transition(await seed(primary, true), 'approve')).status, 404);
  assert.equal((await call('/api/lifecycle/approve/' + id, 'primary', 'POST', { requestId: randomUUID(), tenantId: primary })).status, 400);
  assert.deepEqual(await outcome(id), { state: 'pending', audit: [] });
});
test('managed records cannot be directly edited, created or read through unscoped generic endpoints', async () => {
  const id = await seed();
  for (const [method, path, body] of [
    ['PATCH', '/request/' + id, { state: 'approved' }], ['PUT', '/request/' + id, { tenantId: secondary }],
    ['DELETE', '/request/' + id, undefined], ['POST', '/request', { state: 'approved', tenantId: primary }],
    ['DELETE', '/org/' + primary, undefined], ['GET', '/request/' + id, undefined], ['GET', '/request/options', undefined], ['GET', '/ticket?include=requestId', undefined],
  ] as const) { assert.equal((await call('/api/entities' + path, 'primary', method, body)).status, 403, method + ' ' + path); }
  assert.deepEqual(await outcome(id), { state: 'pending', audit: [] });
});
test('audit failure rolls back the transition and allows retrying after recovery', async () => {
  const id = await seed(), key = randomUUID();
  await srv.db.query("ALTER TABLE mosaic_audit_log ADD CONSTRAINT fixture_audit_outage CHECK (action <> 'workflow:reject') NOT VALID");
  try {
    assert.equal((await transition(id, 'reject', 'primary', key)).status, 500);
    assert.deepEqual(await outcome(id), { state: 'pending', audit: [] });
  } finally { await srv.db.query('ALTER TABLE mosaic_audit_log DROP CONSTRAINT fixture_audit_outage'); }
  assert.equal((await transition(id, 'reject', 'primary', key)).status, 200);
  assert.equal((await outcome(id)).audit.length, 1);
});


test('replaying after a membership is revoked is denied, not a second write', async () => {
  const id = await seed(), requestId = randomUUID();
  assert.equal((await transition(id, 'approve', 'primary', requestId)).status, 200);
  const user = (await srv.db.query<{ id: string }>('SELECT id FROM mosaic_users WHERE email=$1', ['primary@example.test'])).rows[0]!;
  await srv.db.query('UPDATE test_memberships SET roles=$1 WHERE user_id=$2', [[], user.id]);
  try {
    assert.equal((await transition(id, 'approve', 'primary', requestId)).status, 403);
    assert.equal((await outcome(id)).audit.length, 1);
  } finally {
    await srv.db.query('UPDATE test_memberships SET roles=$1 WHERE user_id=$2', [['reviewer'], user.id]);
  }
});

test('PostgreSQL serializes a workflow against concurrent account and global role revocation',
  { skip: !(process.env.GITHUB_ACTIONS === 'true' && process.env.MOSAIC_WORKFLOW_TEST_PG === '1'), timeout: 60000 },
  async () => {
    // Each revoker holds the actual authorization row. Ordinary middleware reads the old
    // committed snapshot; the action must wait for the revoker and authorize using the new one.
    const scenarios = [
      { actor: 'primary', status: 401, change: "UPDATE mosaic_users SET disabled=true WHERE email='primary@example.test'",
        restore: "UPDATE mosaic_users SET disabled=false WHERE email='primary@example.test'" },
      { actor: 'primary', status: 403, change: "UPDATE mosaic_users SET roles='{}' WHERE email='primary@example.test'",
        restore: "UPDATE mosaic_users SET roles=ARRAY['operator'] WHERE email='primary@example.test'" },
      { actor: 'grantonly', status: 403, change: "UPDATE mosaic_roles SET permissions='{}' WHERE name='delegate'",
        restore: "UPDATE mosaic_roles SET permissions=ARRAY['entity:request:update'] WHERE name='delegate'" },
    ];
    for (const scenario of scenarios) {
      const id = await seed();
      // Establish that this actor can act without the revocation.
      assert.equal((await transition(await seed(), 'approve', scenario.actor)).status, 200);
      let request: Promise<Response> | undefined;
      try {
        await srv.db.tx(async (revoker) => {
          await revoker.query(scenario.change);
          let settled = false;
          request = Promise.resolve(transition(id, 'approve', scenario.actor)).then((res) => { settled = true; return res; });
          let waiting = false;
          for (const deadline = Date.now() + 10000; Date.now() < deadline && !settled; ) {
            await revoker.query('SELECT pg_stat_clear_snapshot()');
            const { rows: [check] } = await revoker.query<{ waiting: boolean }>(
              `SELECT EXISTS (SELECT 1 FROM pg_stat_activity w WHERE w.datname = current_database()
               AND pg_backend_pid() = ANY(pg_blocking_pids(w.pid))) AS waiting`,
            );
            if (check?.waiting) { waiting = true; break; }
            await delay(20);
          }
          assert.ok(waiting, 'request must wait for the current authorization row');
        }); // commit the revocation, allowing the action to recheck
        assert.equal((await request!).status, scenario.status);
        assert.deepEqual(await outcome(id), { state: 'pending', audit: [] });
      } finally {
        await request;
        await srv.db.query(scenario.restore);
      }
    }
  });
