import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { generateProjectFiles } from '../src/lib/server/generation';
import { tarGzip } from '../src/lib/server/archive';
import { decryptProviderSecret, encryptProviderSecret } from '../src/lib/server/providers';
import { autoRepair, compileSpec, normalizeSpec, validateSpec } from '../src/lib/server/spec';
import { applyApp, inProcessCaller, loginToken, verifyApp } from '../src/lib/server/mosaic-runtime';
import { createMosaicServer } from '@mosaic-apps/server';
import { frameworkGuideContext } from '../src/lib/server/mosaic-knowledge';
import { frameworkVersion } from '../src/lib/server/template';
import { loginReturn } from '../src/lib/server/login-return';
import { equipmentSpec } from './fixtures/equipment-spec';

const project = () => generateProjectFiles({ name: 'Equipment Loans', slug: 'equipment-loans', spec: equipmentSpec, app: compileSpec(equipmentSpec) });

test('both Studio scaffolds carry the Cloud project and framework that shipped them', () => {
  const projectId = '5453e3f1-6271-46b3-9256-793f5f05e55f';
  for (const framework of ['sveltekit', 'nextjs'] as const) {
    const files = generateProjectFiles({ name: 'Equipment Loans', slug: 'equipment-loans', spec: equipmentSpec, app: compileSpec(equipmentSpec), framework, projectId });
    const config = files.find(({ path }) => path.endsWith('/studio/cloud-release.ts'))!.content;
    assert.ok(config.includes(JSON.stringify(projectId)));
    assert.ok(config.includes(JSON.stringify(frameworkVersion(framework))));
  }
  assert.equal(loginReturn(`/projects/${projectId}?tab=source`), `/projects/${projectId}?tab=source`);
  assert.equal(loginReturn(`//other.example/projects/${projectId}`), '/');
});

test('Next.js releases ship the framework Studio with clean build inputs', () => {
  const files = generateProjectFiles({ name: 'Equipment Loans', slug: 'equipment-loans', spec: equipmentSpec, app: compileSpec(equipmentSpec), framework: 'nextjs' });
  const paths = new Set(files.map((file) => file.path));
  assert.ok(paths.has('app/studio/[[...path]]/route.js'));
  assert.ok(paths.has('studio-source/routes/studio/pages/[id]/+page.svelte'));
  assert.ok(paths.has('studio-source/routes/studio/forms/[id]/+page.svelte'));
  assert.ok(paths.has('studio-source/lib/studio/components/Canvas.svelte'));
  assert.ok(paths.has('runtime/Artifact.svelte'));
  assert.ok(paths.has('runtime.vite.config.mjs'));
  assert.ok(!paths.has('app/studio/page.jsx'));
  assert.ok(!files.some(({ path }) => /(?:\.studio-build|_mosaic-studio|_mosaic-runtime)\//.test(path)));
});

test('a release is the full mosaic create project: one app with the API and Studio built in', () => {
  const files = project();
  const paths = new Set(files.map((file) => file.path));
  for (const required of ['package.json', '.gitignore', 'AGENTS.md', '.agents/skills/mosaic-app/SKILL.md', 'apps/web/package.json', 'apps/web/src/routes/api/[...path]/+server.ts', 'apps/web/src/routes/studio/+layout.svelte']) {
    assert.ok(paths.has(required), required);
  }
  assert.ok(![...paths].some((path) => path.startsWith('apps/studio/')), 'Studio lives inside the web app');
  assert.ok(![...paths].some((path) => path.endsWith('gitignore') && !path.endsWith('.gitignore')));
  assert.equal(files.length, paths.size);
});

test('the generated entities replace the demo ones, and nothing is left unfilled', () => {
  const files = project();
  const entityFiles = files.filter((file) => file.path.startsWith('apps/web/src/lib/server/entities/')).map((file) => file.path.split('/').at(-1));
  assert.deepEqual(entityFiles.sort(), ['employee.entity.json', 'equipment.entity.json', 'loan.entity.json']);
  for (const file of files) assert.doesNotMatch(file.content, /__[A-Z_]+__/, `${file.path} still has a template placeholder`);
  assert.match(files.find((file) => file.path === 'apps/web/package.json')!.content, /"@equipment-loans\/web"/);
});

test('a Vercel install can load the generated Vite config from the web workspace alone', () => {
  const files = project();
  const config = files.find((file) => file.path === 'apps/web/vite.config.ts');
  assert.match(config!.content, /from '\.\/scripts\/vercel-adapter\.ts'/);
  assert.ok(files.some((file) => file.path === 'apps/web/scripts/vercel-adapter.ts'));
});

test('the app imports its generated pages and forms on first boot', () => {
  const files = project();
  const mosaic = files.find((file) => file.path === 'apps/web/src/lib/server/mosaic.ts')!.content;
  assert.match(mosaic, /createMosaicServerProvider\(\(\) => createMosaicServer\(\{/);
  assert.match(mosaic, /\}\)\.then\(importGeneratedApp\)\);/);
  const app = JSON.parse(files.find((file) => file.path === 'apps/web/src/lib/server/mosaic-app.json')!.content);
  assert.deepEqual(app.pages.map((page: { route: string }) => page.route), ['/', '/dashboard', '/equipment', '/employees', '/loans', '/login']);
  assert.ok(files.some((file) => file.path === 'apps/web/src/lib/server/import-generated.ts'));
});

test('a fresh inventory app without a home publishes its real workspace at the root', async () => {
  const draft = normalizeSpec({
    name: 'Office Inventory', summary: 'Track stock and supplies.',
    entities: [
      { name: 'supply', label: 'Supply', labelPlural: 'Supplies', fields: [{ name: 'name', required: true }] },
      { name: 'private_note', label: 'Private note', labelPlural: 'Private notes', permissions: { read: ['admin'] }, fields: [{ name: 'note' }] },
    ],
    pages: [{ slug: 'home', route: '/inventory', title: 'Inventory overview', kind: 'dashboard', sections: [
      { kind: 'records', title: 'Supplies', entity: 'supply' },
    ] }],
  });
  assert.ok(!autoRepair(draft).spec.pages.some((page) => page.route === '/'), 'an existing app keeps its routes');
  const { spec } = autoRepair(draft, { ensureHome: true });
  assert.deepEqual(autoRepair(spec, { ensureHome: true }).spec, spec, 'the repair must be idempotent');
  assert.deepEqual(validateSpec(spec), []);
  assert.equal(spec.pages.find((page) => page.route === '/inventory')?.slug, 'inventory');
  assert.equal(spec.pages.find((page) => page.route === '/supplies')?.inMenu, false);
  const explicitHome = autoRepair(equipmentSpec, { ensureHome: true }).spec.pages.find((page) => page.route === '/');
  assert.deepEqual(explicitHome, equipmentSpec.pages[0], 'keep an explicitly designed home page');
  const app = compileSpec(spec);
  const root = app.pages.find((page) => page.route === '/')!;
  assert.equal(root.settings?.requiresAuth, true);
  assert.deepEqual(root.root.children?.filter((node) => node.type === 'entityTable').map((node) => node.props?.entity), ['supply']);
  const server = await createMosaicServer({
    databaseUrl: 'pglite://memory', auth: { jwtSecret: 'isolated-inventory-regression-credential' },
    seed: { admin: { email: 'inventory@example.test', password: 'fixture-only-password' }, demo: false },
  });
  try {
    const token = await loginToken(inProcessCaller(server, ''), 'inventory@example.test', 'fixture-only-password');
    const call = inProcessCaller(server, token);
    assert.deepEqual((await applyApp(call, app, { allowDestructive: false })).errors, []);
    const pages = await call('GET', '/api/pages?published=true');
    assert.equal(pages.status, 200);
    const home = pages.body.data.filter((page: { route: string }) => page.route === '/');
    assert.equal(home.length, 1);
    assert.equal(home[0].name, 'Office Inventory');
    assert.equal(home[0].settings.requiresAuth, true);
    assert.doesNotMatch(JSON.stringify(home[0]), /Build this page in Mosaic Studio/);
  } finally {
    await server.close();
  }
});

test('a managed leave submission generates backend code and an OpenAPI contract from the same form', async () => {
  const { spec } = autoRepair(normalizeSpec({
    name: 'LeaveDesk', roles: ['viewer'],
    entities: [
      { name: 'organization', label: 'Organization', labelPlural: 'Organizations', fields: [{ name: 'name', required: true }] },
      { name: 'employee', label: 'Employee', labelPlural: 'Employees', fields: [
        { name: 'name', required: true }, { name: 'email', format: 'email', required: true, unique: true },
        { name: 'organization', type: 'ref', refEntity: 'organization', required: true },
      ] },
      { name: 'leave_request', label: 'Leave request', labelPlural: 'Leave requests', permissions: { create: ['viewer'] }, fields: [
        { name: 'reason', required: true }, { name: 'startDate', type: 'date', required: true },
        { name: 'employee', type: 'ref', refEntity: 'employee', required: true },
        { name: 'organization', type: 'ref', refEntity: 'organization', required: true },
        { name: 'status', type: 'enum', required: true, options: ['Pending Approval', 'Approved'] },
      ], submission: { profile: { entity: 'employee', emailField: 'email' }, managed: [
        { field: 'employee', source: 'profile', value: 'id' },
        { field: 'organization', source: 'profile', value: 'organization' },
        { field: 'status', source: 'constant', value: 'Pending Approval' },
      ] } },
    ],
    sampleData: [
      { entity: 'organization', records: [{ name: 'Summit' }] },
      { entity: 'employee', records: [{ name: 'Thandi', email: 'thandi@example.com', organization: 'Summit' }] },
      { entity: 'leave_request', records: [{ reason: 'Holiday', startDate: '2026-12-01', employee: 'Thandi', organization: 'Summit', status: 'Pending Approval' }] },
    ],
  }));
  assert.deepEqual(validateSpec(spec), []);
  const app = compileSpec(spec);
  assert.deepEqual(app.forms.find((form) => form.entity === 'leave_request')?.root.children?.[0]?.children?.map((node) => node.props?.binding), ['reason', 'startDate']);
  assert.deepEqual(app.entities.find((entity) => entity.name === 'leave_request')?.permissions?.create, ['admin']);
  for (const framework of ['sveltekit', 'nextjs'] as const) {
    const files = generateProjectFiles({ name: 'LeaveDesk', slug: 'leave-desk', spec, app, framework });
    const contract = JSON.parse(files.find((file) => file.path === 'mosaic/openapi.json')!.content);
    assert.deepEqual(Object.keys(contract.paths['/extensions/leave-request/submit'].post.requestBody.content['application/json'].schema.properties), ['reason', 'startDate']);
    assert.ok(files.some((file) => file.path.endsWith('/create-workflows.js')));
  }
  assert.deepEqual(await verifyApp(spec, app), []);
});

test('release archive is a valid gzip-wrapped tar', () => {
  const archive = tarGzip([{ path: 'README.md', content: '# App\n' }]);
  assert.equal(archive[0], 0x1f); assert.equal(archive[1], 0x8b);
  const tar = gunzipSync(archive);
  assert.equal(tar.subarray(0, 9).toString(), 'README.md');
  assert.equal(tar.subarray(257, 262).toString(), 'ustar');
});

test('clinic submissions resolve the patient by email and accept a visible provider choice', async () => {
  const { spec } = autoRepair(normalizeSpec({
    name: 'Clinic appointments',
    entities: [
      { name: 'patient', fields: [{ name: 'name', required: true }, { name: 'email', format: 'email', required: true, unique: true }] },
      { name: 'provider', permissions: { read: ['viewer'], create: ['admin'], update: ['admin'], delete: ['admin'] }, fields: [{ name: 'name', required: true }] },
      { name: 'appointment', permissions: { create: ['viewer'] }, fields: [
        { name: 'reason', required: true },
        { name: 'scheduledAt', type: 'datetime', required: true },
        { name: 'requestedAt', type: 'datetime' },
        { name: 'rescheduleRequestedAt', type: 'datetime' },
        { name: 'patient', type: 'ref', refEntity: 'patient', required: true },
        { name: 'provider', type: 'ref', refEntity: 'provider', required: true },
        { name: 'status', type: 'enum', options: ['Requested', 'Confirmed'], required: true },
      ], submission: { profile: { entity: 'patient', emailField: 'email' }, selectable: ['provider'], managed: [
        { field: 'patient', source: 'profile', value: 'email' },
        { field: 'status', source: 'constant', value: 'Requested' },
        { field: 'requestedAt', source: 'now', value: '' },
        { field: 'rescheduleRequestedAt', source: 'empty', value: '' },
      ] } },
    ],
    sampleData: [
      { entity: 'patient', records: [{ name: 'Patient A', email: 'patient@example.com' }] },
      { entity: 'provider', records: [{ name: 'Provider A' }] },
      { entity: 'appointment', records: [{ reason: 'Checkup', patient: 'Patient A', provider: 'Provider A', status: 'Requested', scheduledAt: '2026-12-01T09:30:00Z' }] },
    ],
  }));
  assert.deepEqual(validateSpec(spec), []);
  assert.equal(spec.entities[2]?.submission?.managed.find((field) => field.field === 'patient')?.value, 'id');
  const app = compileSpec(spec);
  assert.deepEqual(app.entities.find((entity) => entity.name === 'patient')?.permissions?.read, ['admin']);
  assert.deepEqual(app.entities.find((entity) => entity.name === 'provider')?.permissions?.read, ['viewer']);
  assert.deepEqual(app.workflows?.[0]?.input.properties, {
    reason: { type: 'string' }, scheduledAt: { type: 'string', format: 'date-time' }, provider: { type: 'string', format: 'uuid' },
  });
  assert.deepEqual(app.forms.find((form) => form.entity === 'appointment')?.root.children?.[0]?.children?.map((node) => node.props?.binding), ['reason', 'scheduledAt', 'provider']);
  for (const framework of ['sveltekit', 'nextjs'] as const) {
    const files = generateProjectFiles({ name: spec.name, slug: 'clinic', spec, app, framework });
    const openApi = JSON.parse(files.find((file) => file.path === 'mosaic/openapi.json')!.content);
    assert.deepEqual(openApi.paths['/extensions/appointment/submit'].post.requestBody.content['application/json'].schema.properties,
      app.workflows?.[0]?.input.properties);
  }
  assert.deepEqual(await verifyApp(spec, app), []);

  const submission = spec.entities[2]!.submission!;
  submission.managed = submission.managed.filter((field) => field.field !== 'patient');
  assert.deepEqual(validateSpec(autoRepair(spec).spec), []);
  spec.entities[1]!.permissions.read = ['admin'];
  const roleError = validateSpec(spec).join('\n');
  assert.match(roleError, /appointment\.provider: a selectable link needs a separate directory/);
  assert.match(roleError, /"provider" read roles: admin\. "appointment" submit roles: viewer\./);
  assert.deepEqual(autoRepair(spec).spec.entities[1]!.permissions.read, ['admin']);

  spec.entities.push({ ...spec.entities[2]!, name: 'reminder', fields: [
    { ...spec.entities[2]!.fields.find((field) => field.name === 'provider')!, name: 'appointment', refEntity: 'appointment' },
  ], submission: { managed: [], selectable: ['appointment'] } });
  const protectedError = validateSpec(spec).find((issue) => issue.startsWith('reminder.appointment:'));
  assert.match(protectedError ?? '', /"appointment" contains protected records and cannot be a lookup/);
  assert.match(protectedError ?? '', /Do not broaden "appointment" permissions/);
  spec.entities.pop();
  spec.entities[2]!.submission!.selectable = [];
  assert.match(validateSpec(spec).join('\n'), /appointment\.provider: choose a server-managed profile link/);
});

test('framework context retrieves bounded excerpts from the shipped guides', () => {
  const context = frameworkGuideContext('Configure OAuth, notifications, and maps');
  assert.match(context, /\[app-integrations\.md\]/);
  assert.match(context, /OAuth/);
  assert.ok(context.length < 2000);
});

test('release archive stores long paths in the ustar prefix', () => {
  const path = `${'nested/'.repeat(20)}file.svelte`;
  const tar = gunzipSync(tarGzip([{ path, content: 'x' }]));
  const field = (start: number, end: number) => tar.subarray(start, end).toString().replace(/\0.*$/s, '');
  assert.equal(`${field(345, 500)}/${field(0, 100)}`, path);
});

test('provider credentials are encrypted and recoverable server-side', () => {
  const encrypted = encryptProviderSecret('provider-secret-value');
  assert.notEqual(encrypted.ciphertext, 'provider-secret-value');
  assert.equal(decryptProviderSecret(encrypted), 'provider-secret-value');
});
