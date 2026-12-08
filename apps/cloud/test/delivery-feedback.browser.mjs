
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const app = resolve(dirname(self), '..');
const root = resolve(app, '../..');
const password = 'local-synthetic-browser-password';
const roles = ['owner', 'admin', 'member'];

if (process.argv[2] === '--seed') {
  assert.ok(process.env.CLOUD_DATABASE_URL?.startsWith('pglite://') && process.env.CLOUD_DEDICATED_WORKER === 'true');
  const project = process.argv[3];
  const { getCloudDb } = await import('../src/lib/server/db.ts');
  const { hashPassword } = await import('@mosaic-apps/server');
  const db = await getCloudDb();
  const org = randomUUID();
  try {
    await db.query("INSERT INTO cloud_organizations (id,name,slug) VALUES ($1,'Test organization','test-organization')", [org]);
    for (const role of roles) {
      const user = randomUUID();
      await db.query('INSERT INTO cloud_users (id,email,name,password_hash) VALUES ($1,$2,$3,$4)', [user, role + '@example.test', role, hashPassword(password)]);
      await db.query('INSERT INTO cloud_memberships (organization_id,user_id,role) VALUES ($1,$2,$3)', [org, user, role]);
    }
    await db.query("INSERT INTO cloud_projects (id,organization_id,name,slug,status) VALUES ($1,$2,'Synthetic delivery fixture','synthetic-delivery-fixture','failed')", [project, org]);
    await db.query("INSERT INTO cloud_releases (id,project_id,version,checksum,file_count) VALUES ($1,$2,1,'synthetic',0)", [randomUUID(), project]);
    await db.query("INSERT INTO cloud_jobs (id,project_id,kind,status,progress,stage,error) VALUES ($1,$2,'deliver','failed',80,'Delivering to your providers','Test: reconnect Vercel')", [randomUUID(), project]);
  } finally {
    await db.close();
  }
  process.exit(0);
}

for (const filename of ['.env','.env.local','.env.development','.env.development.local','.env.production','.env.production.local']) {
  assert.ok(!existsSync(join(app, filename)), 'Run from a clean checkout without Cloud environment files');
}
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|HOME|USERPROFILE|TEMP|TMP|TMPDIR|LOCALAPPDATA|APPDATA)$/i.test(key)));
const fixture = await mkdtemp(join(tmpdir(), 'mosaic-cloud-feedback-'));
const env = {
  ...baseEnv,
  CLOUD_DATABASE_URL: 'pglite://' + join(fixture, 'db'),
  CLOUD_ADMIN_EMAIL: '',
  CLOUD_DEDICATED_WORKER: 'true',
  CLOUD_SESSION_SECRET: randomBytes(32).toString('hex'),
  CLOUD_PROVIDER_SECRET_KEY: randomBytes(32).toString('base64url'),
  NO_PROXY: '127.0.0.1,localhost',
};
const project = randomUUID();
const socket = createServer();
const port = await new Promise((resolve, reject) => {
  socket.once('error', reject);
  socket.listen(0, '127.0.0.1', () => { const address = socket.address(); if (!address || typeof address === 'string') return reject(new Error('Loopback TCP address missing')); resolve(address.port); });
});
await new Promise((resolve) => socket.close(resolve));
const origin = 'http://127.0.0.1:' + port;
const path = '/projects/' + project;
let vite, browser;
let logs = '';
let startupError;
/** @param {string[]} args @param {import('node:child_process').StdioOptions} stdio */
const spawnLocal = (args, stdio) => spawn(process.execPath, args, { cwd: app, env, windowsHide: true, stdio });
/** @param {import('node:child_process').ChildProcess} child */
const exited = (child) => new Promise((resolve,reject) => {
  child.once('error', reject);
  child.once('exit', (code, signal) => resolve(code ?? signal));
});
try {
  assert.equal(await exited(spawnLocal(['--import','tsx',self,'--seed',project], 'inherit')), 0, 'Synthetic fixture preparation');
  vite = spawnLocal([join(root,'node_modules/vite/bin/vite.js'),'--force','--host','127.0.0.1','--port',String(port),'--strictPort'], ['ignore','pipe','pipe']);
  vite.once('error', (error) => { startupError = error; });
  for (const pipe of [vite.stdout,vite.stderr]) pipe?.on('data', (chunk) => { logs = (logs + chunk).slice(-18000); });
  let healthy = false;
  let last;
  for (const deadline = Date.now() + 210000; Date.now() < deadline;) {
    if (startupError || vite.exitCode !== null) throw startupError ?? new Error('Vite stopped: ' + vite.exitCode);
    try {
      const reply = await fetch(origin + '/api/health', { signal: AbortSignal.timeout(60000) });
      last = reply.status;
      if (reply.ok && (await reply.json()).database === 'pglite') { healthy = true; break; }
    } catch (error) { last = error instanceof Error ? error.message : String(error); }
    await delay(500);
  }
  assert.ok(healthy, 'Local PGlite health: ' + last);
  console.log('PASS isolated fixture health');
  const { chromium } = await import('playwright');
  const executablePath = process.env.MOSAIC_TEST_BROWSER_PATH;
  browser = await chromium.launch({ headless: true, channel: !executablePath && process.platform === 'win32' ? 'msedge' : undefined, executablePath, env });
  for (const role of roles) {
    const context = await browser.newContext({ viewport: { width: 1360, height: 920 } });
    try {
      await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(45000);
      await page.goto(origin + '/login?next=' + encodeURIComponent(path), { waitUntil: 'domcontentloaded', timeout: 90000 });
      await page.locator('input[name=email]').fill(role + '@example.test');
      await page.locator('input[name=password]').fill(password);
      await page.getByRole('button',{ name: 'Sign in', exact: true }).click();
      await page.waitForURL((url) => url.pathname === path);
      await page.getByRole('heading',{ name: 'Synthetic delivery fixture' }).waitFor();
      await page.locator('aside').getByText('ready',{ exact: true }).waitFor();
      await page.getByText('Delivery could not finish',{ exact: true }).waitFor();
      await page.getByText('Test: reconnect Vercel',{ exact: true }).waitFor();
      assert.equal(await page.getByText('80%',{ exact: true }).count(),0,role + ': stale percentage');
      assert.equal(await page.getByRole('button',{ name: 'Retry delivery', exact: true }).count(),role === 'member' ? 0 : 1,role + ': conversation retry');
      const source = page.getByRole('tab',{ name: 'Source & delivery', exact: true });
      for(let attempt=0; attempt<8 && await source.getAttribute('aria-selected') !== 'true'; attempt++) {
        await source.click();
        await delay(750);
      }
      assert.equal(await source.getAttribute('aria-selected'),'true');
      const history = page.locator('.surface').filter({ has: page.getByRole('heading',{ name: 'Activity', exact: true }) }); await history.waitFor();
      assert.equal(await history.getByRole('button',{ name: 'Retry', exact: true }).count(),role === 'member' ? 0 : 1,role + ': history retry');
      console.log('PASS saved release and failed delivery controls: ' + role);
    } finally { await context.close(); }
  }
} catch (error) {
  console.error(logs);
  throw error;
} finally {
  await browser?.close();
  if (vite && vite.exitCode === null && !startupError) {
    const stop = exited(vite).catch(()=>{});
    vite.kill();
    await stop;
  }
  await rm(fixture, { recursive: true, force: true, maxRetries: 3 });
}
