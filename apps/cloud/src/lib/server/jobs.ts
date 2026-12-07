import type { Db } from '@mosaic-apps/server';
import { waitUntil } from '@vercel/functions';
import { getCloudDb, id } from './db';
import type { ProjectBlueprint } from './groq';
import { AI_PROVIDERS, aiModel } from './ai';
import { aiConfigFor } from './ai-settings';
import { planFeatures, refineBrief, type Answer, type BuildFeature } from './agents';
import { buildApp } from './build-app';
import { discardPreview, publishToPreview } from './preview';
import { drainPreviewCleanup } from './preview-schema';
import { applyApp, httpCaller, loginToken } from './mosaic-runtime';
import { randomBytes } from 'node:crypto';
import { blueprintFromSpec, compileSpec, type AppSpec, type CompiledApp } from './spec';
import { generateProjectFiles, persistGeneratedRelease, persistReleaseFiles, type GeneratedFile } from './generation';
import { writeCustomCode, type CustomCode } from './custom-code';
import { verifyReleaseInSandbox } from './app-sandbox';
import { frameworkVersion } from './template';
import { decryptProviderSecret, encryptProviderSecret, VercelCredentialError, type Provider } from './providers';
import { createGitHubRepository, createVercelProject, deleteProviderResource, deployToVercel, provisionNeon, pushToGitHub, releaseFramework, vercelDeploymentStatus } from './delivery';
import { removeProjectData } from './project-data';
import { frameworkLabel, type AppFramework } from '../framework';

export type JobKind = 'generate' | 'deliver' | 'vercel-status' | 'delete' | 'upgrade';
export interface ClaimedJob { id: string; project_id: string; kind: JobKind; metadata: Record<string, any>; attempts: number; lease_id: string }
export interface JobContext { db: Db; job: ClaimedJob; stage(text: string, progress: number): Promise<void>; think(agent: string, message: string): Promise<void>; pause(questions: unknown[], message: string): Promise<void>; enqueue(kind: JobKind, metadata: Record<string, unknown>, delaySeconds?: number): Promise<void>; requeue(delaySeconds: number, metadata: Record<string, unknown>): Promise<void> }
export type JobHandler = (context: JobContext) => Promise<void>;

const MAX_ATTEMPTS = 3;
const LEASE_SECONDS = 90;
const HEARTBEAT_MS = 20_000;
class JobLeaseLost extends Error {}

export async function enqueueJob(db: Db, input: { projectId: string; kind: JobKind; metadata?: Record<string, unknown>; stage?: string; delaySeconds?: number }): Promise<string> {
  const jobId = id();
  await db.query(
    `INSERT INTO cloud_jobs (id, project_id, kind, status, progress, stage, metadata, run_after)
     VALUES ($1, $2, $3, 'queued', 0, $4, $5::jsonb, now() + make_interval(secs => $6))`,
    [jobId, input.projectId, input.kind, input.stage ?? 'Queued', JSON.stringify(input.metadata ?? {}), input.delaySeconds ?? 0],
  );
  return jobId;
}

export async function queueLatestDelivery(db: Db, projectId: string): Promise<string | undefined> {
  return db.tx(async (tx) => {
    const { rows: [project] } = await tx.query<{ status: string }>('SELECT status FROM cloud_projects WHERE id = $1 FOR UPDATE', [projectId]);
    if (!project || ['deleting', 'delete_failed'].includes(project.status)) return 'This project is being removed.';
    const active = await tx.query("SELECT 1 FROM cloud_jobs WHERE project_id = $1 AND status IN ('queued', 'running') LIMIT 1", [projectId]);
    if (active.rows.length) return 'Wait for the current job to finish before delivering.';
    const { rows: [release] } = await tx.query<{ id: string; framework_only: boolean }>(`
      SELECT release.id, EXISTS (SELECT 1 FROM cloud_jobs job WHERE job.project_id = release.project_id
        AND job.kind = 'upgrade' AND job.metadata->>'generatedReleaseId' = release.id::text) AS framework_only
      FROM cloud_releases release WHERE release.project_id = $1 AND release.status = 'ready' ORDER BY release.version DESC LIMIT 1`, [projectId]);
    if (!release) return 'Build a release before delivering.';
    if (release.framework_only) return 'The framework upgrade is on GitHub main. Deploy that branch to preserve repository edits and published Studio changes.';
    const connection = await tx.query(
      `SELECT 1 FROM cloud_provider_connections connection JOIN cloud_projects project ON project.organization_id = connection.organization_id
       WHERE project.id = $1 AND connection.status = 'connected' AND connection.provider IN ('github', 'vercel', 'neon') LIMIT 1`, [projectId],
    );
    if (!connection.rows.length) return 'Connect a provider in Settings before delivering.';
    await enqueueJob(tx, { projectId, kind: 'deliver', metadata: { releaseId: release.id }, stage: 'Waiting to deliver the latest release' });
    await tx.query("UPDATE cloud_projects SET status = 'queued', updated_at = now() WHERE id = $1", [projectId]);
  });
}

export async function githubRelease(db: Db, projectId: string) {
  const { rows: [release] } = await db.query<{ id: string; framework_version: string | null; branch: string | null }>(`
    SELECT release.id, release.framework_version, job.metadata->>'githubBranch' AS branch FROM cloud_releases release
    JOIN cloud_jobs job ON job.project_id = release.project_id AND job.metadata->>'releaseId' = release.id::text
    WHERE release.project_id = $1 AND release.status = 'ready' AND job.metadata ? 'githubCommit'
    ORDER BY release.version DESC LIMIT 1`, [projectId]);
  return release;
}

export async function queueFrameworkUpgrade(db: Db, projectId: string): Promise<string | undefined> {
  return db.tx(async (tx) => {
    const { rows: [project] } = await tx.query<{ status: string; app_framework: AppFramework; github_repository: string | null }>(
      'SELECT status, app_framework, github_repository FROM cloud_projects WHERE id = $1 FOR UPDATE', [projectId]);
    if (!project || ['deleting', 'delete_failed'].includes(project.status)) return 'This project is being removed.';
    const active = await tx.query("SELECT 1 FROM cloud_jobs WHERE project_id = $1 AND status IN ('queued', 'running', 'waiting_input') LIMIT 1", [projectId]);
    if (active.rows.length) return 'Finish the current job before upgrading.';
    if (!project.github_repository || !await providerToken(tx, projectId, 'github')) return 'Connect GitHub and deliver a release before upgrading.';
    const release = await githubRelease(tx, projectId);
    if (!release) return 'Deliver a release to GitHub before upgrading.';
    if (release.framework_version === frameworkVersion(project.app_framework)) return 'The GitHub release already uses the current framework.';
    await enqueueJob(tx, { projectId, kind: 'upgrade', metadata: { baseReleaseId: release.id }, stage: 'Waiting to upgrade the framework' });
  });
}

export function isDeliveryJob(kind: string): boolean {
  return kind === 'deliver' || kind === 'vercel-status';
}

// Older rows may have been marked failed even though their release was saved.
export const projectStatusSql = `CASE WHEN project.status = 'failed'
  AND EXISTS (SELECT 1 FROM cloud_releases release WHERE release.project_id = project.id AND release.status = 'ready')
  AND (SELECT job.status = 'failed' AND job.kind IN ('deliver', 'vercel-status') FROM cloud_jobs job WHERE job.project_id = project.id ORDER BY job.created_at DESC, job.id DESC LIMIT 1)
  THEN 'ready' ELSE project.status END`;

async function recordProjectJobFailure(db: Db, projectId: string, kind: string, onlyIfIdle = false): Promise<void> {
  if (kind === 'upgrade') return;
  const delivery = isDeliveryJob(kind);
  await db.query(`UPDATE cloud_projects project SET status = CASE
      WHEN $3::boolean AND EXISTS (SELECT 1 FROM cloud_releases release WHERE release.project_id = project.id AND release.status = 'ready') THEN 'ready'
      ELSE $2 END, updated_at = now()
    WHERE project.id = $1 AND (NOT $4::boolean OR NOT EXISTS (SELECT 1 FROM cloud_jobs job
      WHERE job.project_id = project.id AND job.status IN ('queued', 'running', 'waiting_input')))`,
    [projectId, kind === 'delete' ? 'delete_failed' : 'failed', delivery, onlyIfIdle]);
  if (delivery) {
    // A failed update must not hide the URL of the last successful deployment.
    await db.query(`UPDATE cloud_environments SET status = CASE WHEN url IS NULL THEN 'failed' ELSE 'ready' END, updated_at = now()
      WHERE project_id = $1 AND kind = 'production' AND (NOT $2::boolean OR NOT EXISTS (
        SELECT 1 FROM cloud_jobs job WHERE job.project_id = $1 AND job.status IN ('queued', 'running', 'waiting_input')))`,
      [projectId, onlyIfIdle]);
  }
}

/** Locks the workspace before claiming so two workers cannot run jobs in it at once. */
const runnableProject = `(job.kind = 'delete' OR (
    project.status NOT IN ('deleting', 'delete_failed')
    AND NOT EXISTS (SELECT 1 FROM cloud_jobs waiting WHERE waiting.project_id = job.project_id
      AND waiting.status = 'waiting_input' AND waiting.metadata ? 'generationMode')
  ))`;

export async function claimJob(db: Db): Promise<ClaimedJob | undefined> {
  const expired = await db.query<{ project_id: string; status: string; kind: JobKind }>(
    `UPDATE cloud_jobs SET status = CASE WHEN attempts >= $1 THEN 'failed' ELSE 'queued' END,
         error = CASE WHEN attempts >= $1 THEN 'The job stopped responding.' ELSE NULL END,
         finished_at = CASE WHEN attempts >= $1 THEN now() ELSE NULL END, lease_id = NULL, lease_expires_at = NULL
       WHERE id IN (SELECT id FROM cloud_jobs WHERE status = 'running'
         AND COALESCE(lease_expires_at, started_at + interval '10 minutes') <= now() FOR UPDATE SKIP LOCKED)
       RETURNING project_id, status, kind`,
    [MAX_ATTEMPTS],
  );
  for (const job of expired.rows) {
    if (job.status === 'failed') await recordProjectJobFailure(db, job.project_id, job.kind, true);
  }
  return db.tx(async (tx) => {
    const { rows: [workspace] } = await tx.query<{ id: string }>(
      `SELECT workspace.id FROM cloud_organizations workspace
       JOIN LATERAL (
         SELECT MIN(job.created_at) AS oldest FROM cloud_jobs job JOIN cloud_projects project ON project.id = job.project_id
         WHERE project.organization_id = workspace.id AND job.status = 'queued' AND job.run_after <= now()
           AND ${runnableProject}
       ) due ON due.oldest IS NOT NULL
       WHERE NOT EXISTS (SELECT 1 FROM cloud_jobs job JOIN cloud_projects project ON project.id = job.project_id
         WHERE project.organization_id = workspace.id AND job.status = 'running')
       ORDER BY due.oldest FOR UPDATE OF workspace SKIP LOCKED LIMIT 1`,
    );
    if (!workspace) return undefined;
    const { rows: [claimed] } = await tx.query<ClaimedJob>(
      `UPDATE cloud_jobs SET status = 'running', started_at = now(), attempts = attempts + 1, error = NULL,
         lease_id = $2, lease_expires_at = now() + make_interval(secs => $3)
       WHERE id = (SELECT job.id FROM cloud_jobs job JOIN cloud_projects project ON project.id = job.project_id
         WHERE project.organization_id = $1 AND job.status = 'queued' AND job.run_after <= now()
           AND ${runnableProject}
           AND NOT EXISTS (SELECT 1 FROM cloud_jobs active JOIN cloud_projects owner ON owner.id = active.project_id
             WHERE owner.organization_id = $1 AND active.status = 'running')
         ORDER BY job.created_at FOR UPDATE OF job SKIP LOCKED LIMIT 1)
       RETURNING id, project_id, kind, metadata, attempts, lease_id`,
      [workspace.id, id(), LEASE_SECONDS],
    );
    return claimed;
  });
}

export async function runJob(store: Db, job: ClaimedJob, handlers: Record<string, JobHandler> = HANDLERS): Promise<void> {
  // Match project deletion's lock order. The lease remains locked throughout each write or transaction.
  const guarded = <T>(fn: (tx: Db) => Promise<T>): Promise<T> => store.tx(async (tx) => {
    await tx.query('SELECT id FROM cloud_projects WHERE id = $1 FOR UPDATE', [job.project_id]);
    const lease = await tx.query(`SELECT 1 FROM cloud_jobs WHERE id = $1 AND lease_id = $2
      AND status = 'running' AND lease_expires_at > clock_timestamp() FOR UPDATE`, [job.id, job.lease_id]);
    if (!lease.rows.length) throw new JobLeaseLost();
    return fn(tx);
  });
  const db: Db = { kind: store.kind, close: async () => {}, tx: guarded, query: (sql, params) => guarded((tx) => tx.query(sql, params)) };
  const heartbeat = setInterval(() => {
    void store.query(`UPDATE cloud_jobs SET lease_expires_at = now() + make_interval(secs => $3)
      WHERE id = $1 AND lease_id = $2 AND status = 'running' AND lease_expires_at > clock_timestamp()`,
    [job.id, job.lease_id, LEASE_SECONDS]).catch((cause) => console.error('Job heartbeat failed', cause));
  }, HEARTBEAT_MS);
  heartbeat.unref();
  const context: JobContext = {
    db, job,
    stage: async (text, progress) => {
      await db.query("UPDATE cloud_jobs SET stage = $2, progress = $3, log = log || jsonb_build_array(jsonb_build_object('at', now(), 'message', $2::text)) WHERE id = $1", [job.id, text, progress]);
    },
    think: async (agent, message) => {
      await db.query("UPDATE cloud_jobs SET stage = $2, log = log || jsonb_build_array(jsonb_build_object('at', now(), 'agent', $3::text, 'message', $2::text)) WHERE id = $1", [job.id, message.slice(0, 400), agent]);
    },
    // Waiting for the user's answers: the completion update below only touches running jobs, so this sticks.
    pause: async (questions, message) => {
      await db.tx(async (tx) => {
        await addMessage(tx, job.project_id, message);
        await tx.query("UPDATE cloud_jobs SET status = 'waiting_input', stage = 'Waiting for your answers', lease_id = NULL, lease_expires_at = NULL, metadata = metadata || jsonb_build_object('questions', $2::jsonb) WHERE id = $1", [job.id, JSON.stringify(questions)]);
        await tx.query("UPDATE cloud_projects SET status = 'needs_input', updated_at = now() WHERE id = $1", [job.project_id]);
      });
    },
    enqueue: async (kind, metadata, delaySeconds) => {
      await db.tx(async (tx) => {
        const checkpoint = await tx.query("SELECT 1 FROM cloud_jobs WHERE id = $1 AND metadata ? $2", [job.id, `queued:${kind}`]);
        if (checkpoint.rows.length) return;
        const childId = await enqueueJob(tx, { projectId: job.project_id, kind, metadata, delaySeconds });
        await tx.query('UPDATE cloud_jobs SET metadata = metadata || jsonb_build_object($2::text, $3::text) WHERE id = $1', [job.id, `queued:${kind}`, childId]);
      });
    },
    // Polling reschedules the same row (attempts reset) instead of piling up new jobs.
    requeue: async (delaySeconds, metadata) => { await db.query("UPDATE cloud_jobs SET status = 'queued', attempts = 0, lease_id = NULL, lease_expires_at = NULL, metadata = $2::jsonb, run_after = now() + make_interval(secs => $3) WHERE id = $1", [job.id, JSON.stringify(metadata), delaySeconds]); },
  };
  try {
    const handler = handlers[job.kind];
    if (!handler) throw new Error(`Unknown job kind: ${job.kind}`);
    await guarded(async () => {});
    await handler(context);
    await db.query("UPDATE cloud_jobs SET status = 'completed', progress = 100, finished_at = now(), lease_id = NULL, lease_expires_at = NULL WHERE id = $1", [job.id]);
  } catch (cause) {
    if (cause instanceof JobLeaseLost) return;
    const message = cause instanceof Error ? cause.message.slice(0, 500) : 'Unknown job error';
    console.error(`Job ${job.id} (${job.kind}) failed`, cause);
    await db.tx(async (tx) => {
      await tx.query("UPDATE cloud_jobs SET status = 'failed', error = $2, finished_at = now(), lease_id = NULL, lease_expires_at = NULL, log = log || jsonb_build_array(jsonb_build_object('at', now(), 'message', $2::text)) WHERE id = $1", [job.id, message]);
      await recordProjectJobFailure(tx, job.project_id, job.kind);
    }).catch((failure) => { if (!(failure instanceof JobLeaseLost)) throw failure; });
  } finally {
    clearInterval(heartbeat);
  }
}

/** Drains the queue within a time budget, sleeping briefly for delayed jobs (e.g. deployment polling). */
export async function runJobs(db: Db, budgetMs = 240_000, handlers: Record<string, JobHandler> = HANDLERS): Promise<number> {
  const deadline = Date.now() + budgetMs;
  let ran = 0;
  while (Date.now() < deadline) {
    const job = await claimJob(db);
    if (job) { await runJob(db, job, handlers); ran++; continue; }
    const next = await db.query<{ wait: number | null }>(`SELECT EXTRACT(EPOCH FROM (MIN(job.run_after) - now())) * 1000 AS wait
      FROM cloud_jobs job JOIN cloud_projects project ON project.id = job.project_id
      WHERE job.status = 'queued' AND ${runnableProject}
        AND NOT EXISTS (SELECT 1 FROM cloud_jobs active JOIN cloud_projects owner ON owner.id = active.project_id
        WHERE owner.organization_id = project.organization_id AND active.status = 'running')`);
    const wait = next.rows[0]?.wait;
    if (wait === null || wait === undefined || Date.now() + Number(wait) > deadline) return ran;
    await new Promise((resolve) => setTimeout(resolve, Math.max(250, Math.min(Number(wait), 15_000))));
  }
  return ran;
}

/** Runs queued work after the response is sent; on Vercel this extends the function lifetime. */
export function kickJobs(): void {
  if (process.env.CLOUD_DEDICATED_WORKER === 'true') return;
  waitUntil(getCloudDb().then(async (db) => {
    await drainPreviewCleanup(db).catch((cause) => console.error('Preview cleanup failed', cause));
    await runJobs(db);
    await drainPreviewCleanup(db).catch((cause) => console.error('Preview cleanup failed', cause));
  }).catch((cause) => console.error('Job runner failed', cause)));
}

async function providerToken(db: Db, projectId: string, provider: Provider) {
  const result = await db.query<{ id: string; status: string; secret_ciphertext: string; secret_iv: string; secret_tag: string; metadata: Record<string, any> }>(
    `SELECT connection.id, connection.status, connection.secret_ciphertext, connection.secret_iv, connection.secret_tag, connection.metadata
     FROM cloud_provider_connections connection JOIN cloud_projects project ON project.organization_id = connection.organization_id
     WHERE project.id = $1 AND connection.provider = $2 AND connection.status IN ('connected', 'reconnect_required')
     ORDER BY connection.updated_at DESC LIMIT 1`, [projectId, provider],
  );
  const row = result.rows[0];
  if (provider === 'vercel' && row?.status === 'reconnect_required') throw new VercelCredentialError();
  // Only the workspace's own connection is ever used: projects land in the user's accounts, never the operator's.
  if (!row?.secret_ciphertext) return undefined;
  return { token: decryptProviderSecret({ ciphertext: row.secret_ciphertext, iv: row.secret_iv, tag: row.secret_tag }), metadata: row.metadata,
    id: row.id, ciphertext: row.secret_ciphertext };
}

async function useVercel<T>(db: Db, connection: NonNullable<Awaited<ReturnType<typeof providerToken>>>, run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (cause) {
    if (cause instanceof VercelCredentialError) {
      await db.query("UPDATE cloud_provider_connections SET status = 'reconnect_required', updated_at = now() WHERE id = $1 AND secret_ciphertext = $2",
        [connection.id, connection.ciphertext]);
    }
    throw cause;
  }
}

interface ProjectRow { id: string; name: string; slug: string; prompt: string; include_home: boolean; include_login: boolean; app_framework: AppFramework; ui_system: string; ui_theme: string; blueprint: ProjectBlueprint | null; github_repository: string | null; vercel_project_id: string | null; neon_project_id: string | null; app_spec: AppSpec | null; deploy_secret: { ciphertext: string; iv: string; tag: string } | null; database_secret: { ciphertext: string; iv: string; tag: string } | null }

async function loadProject(db: Db, projectId: string): Promise<ProjectRow> {
  const result = await db.query<ProjectRow>('SELECT id, name, slug, prompt, include_home, include_login, app_framework, ui_system, ui_theme, blueprint, github_repository, vercel_project_id, neon_project_id, app_spec, deploy_secret, database_secret FROM cloud_projects WHERE id = $1', [projectId]);
  if (!result.rows[0]) throw new Error('Project no longer exists.');
  return result.rows[0];
}

async function addMessage(db: Db, projectId: string, content: string) {
  await db.query(
    `INSERT INTO cloud_messages (id, conversation_id, role, content)
     SELECT $2, id, 'assistant', $3 FROM cloud_conversations WHERE project_id = $1 ORDER BY created_at LIMIT 1`, [projectId, id(), content],
  );
}

const generate: JobHandler = async ({ db, job, stage, think, pause, enqueue, requeue }) => {
  const project = await loadProject(db, job.project_id);
  await db.query("UPDATE cloud_projects SET status = 'generating', updated_at = now() WHERE id = $1", [project.id]);
  const options = `framework=${frameworkLabel(project.app_framework)}, homepage=${project.include_home ? 'yes' : 'no'}, sign-in=${project.include_login ? 'yes' : 'no'}, theme=${project.ui_theme}`;
  const metadata = job.metadata;
  const answers = (metadata.answers ?? []) as Answer[];
  const refinedSpec = metadata.refinedSpec as string | undefined;
  const codeMode = metadata.generationMode === 'one-shot-code';
  const carriedCode = !codeMode && (metadata.reuseBlueprint || metadata.revise) ? await latestCustomCode(db, project.id) : null;
  const sandboxBuild = codeMode || Boolean(carriedCode);
  if (metadata.generationMode && !refinedSpec) {
    await stage('Evaluating your brief', 3);
    const refined = await refineBrief({
      brief: project.prompt, answers, options, config: await aiConfigFor(metadata.userId), customCode: codeMode,
      onWait: (seconds) => think('Brief evaluator', `Retrying brief evaluation in ${seconds}s after an AI rate limit…`),
    });
    if (refined.questions.length) {
      await pause(refined.questions, `Before I plan the build, I need your input:\n${refined.questions.map((item) => `• ${item.question}`).join('\n')}`);
      return;
    }
    await requeue(0, { ...metadata, refinedSpec: refined.spec, questions: [] });
    return;
  }
  let spec: AppSpec;
  let app: CompiledApp;
  const verifiedSpec = job.metadata.verifiedSpec as AppSpec | undefined;
  if (job.metadata.generationMode === 'staged') {
    if (!refinedSpec) throw new Error('The evaluated brief is missing.');
    const featurePlan = metadata.featurePlan as BuildFeature[] | undefined;
    const index: number = metadata.completedFeatures ?? 0;
    if (featurePlan && index === featurePlan.length && project.app_spec) {
      spec = project.app_spec;
      app = compileSpec(spec);
    } else {
      const ai = await aiConfigFor(metadata.userId);
      let respondingModel = aiModel(ai);
      ai.onModel = (model) => { respondingModel = model; };
      const planning = { brief: project.prompt, answers, options, config: ai };
      if (!featurePlan) {
        await stage('Planning features and acceptance checks', 7);
        const features = await planFeatures({ ...planning, refinedSpec, onWait: (seconds) => think('Planner', `Retrying feature planning in ${seconds}s after an AI rate limit…`) });
        await requeue(0, { ...metadata, featurePlan: features });
        return;
      }
      const feature = featurePlan[index];
      if (!feature || (index && !project.app_spec)) throw new Error('The feature checkpoint is incomplete.');
      const label = `Feature ${index + 1} of ${featurePlan.length} · ${feature.name}`;
      const progress = (percent: number) => 10 + Math.floor(78 * (index + percent / 100) / featurePlan.length);
      await stage(label, progress(0));
      let featureSpec = metadata.pendingFeatureSpec as AppSpec | undefined;
      if (!featureSpec) {
        const acceptance = feature.acceptance.map((check) => `- ${check}`).join('\n');
        const featureBrief = `Current feature: ${feature.name}\n${feature.scope}\n\nAcceptance checks:\n${acceptance}`;
        const brief = `Product context, including requirements and dependencies for later features:\n${refinedSpec}\n\n${featureBrief}`;
        const reviewBrief = index + 1 === featurePlan.length
          ? `${featureBrief}\n\nReview this feature and the complete agreed spec:\n${refinedSpec}`
          : featureBrief;
        const result = await buildApp({
          ai, brief, answers: [], options, feature, reviewBrief, current: project.app_spec ?? undefined, change: feature.scope, askQuestions: false,
        }, { think, progress: async (percent) => { await db.query('UPDATE cloud_jobs SET progress = $2 WHERE id = $1', [job.id, progress(percent)]); } });
        if (result.status !== 'built' || !result.reviewApproved) throw new Error(`${feature.name} did not pass review. The last verified preview is still available if a feature was published.`);
        featureSpec = result.spec;
        await db.query("UPDATE cloud_jobs SET metadata = metadata || jsonb_build_object('pendingFeatureSpec', $2::jsonb) WHERE id = $1", [job.id, JSON.stringify(featureSpec)]);
      }
      await stage(`Publishing ${feature.name} to preview`, progress(90));
      await publishToPreview(project, featureSpec, compileSpec(featureSpec), `${job.id}:${index}`);
      const next = { ...metadata, completedFeatures: index + 1, pendingFeatureSpec: undefined };
      await db.tx(async (tx) => {
        await tx.query('UPDATE cloud_projects SET app_spec = $2::jsonb, blueprint = $3::jsonb, planner_model = $4, planned_at = now(), updated_at = now() WHERE id = $1', [project.id, JSON.stringify(featureSpec), JSON.stringify(blueprintFromSpec(featureSpec)), respondingModel]);
        await addMessage(tx, project.id, `${label} is ready in Preview. It passed database CRUD checks and AI review against the acceptance criteria.`);
        await tx.query('UPDATE cloud_jobs SET metadata = $2::jsonb WHERE id = $1', [job.id, JSON.stringify(next)]);
      });
      await requeue(0, next);
      return;
    }
  } else if (verifiedSpec || (job.metadata.reuseBlueprint && project.app_spec)) {
    // Settings-only change (e.g. theme): rebuild, commit and redeploy the same verified spec.
    spec = verifiedSpec ?? project.app_spec!;
    if (!verifiedSpec && typeof job.metadata.allowRegistration === 'boolean') {
      spec = { ...spec, allowRegistration: job.metadata.allowRegistration };
      await db.tx(async (tx) => {
        if (!sandboxBuild) await tx.query('UPDATE cloud_projects SET app_spec = $2::jsonb, updated_at = now() WHERE id = $1', [project.id, JSON.stringify(spec)]);
        await tx.query("UPDATE cloud_jobs SET metadata = metadata || jsonb_build_object('verifiedSpec', $2::jsonb) WHERE id = $1", [job.id, JSON.stringify(spec)]);
      });
    }
    app = compileSpec(spec);
    await stage(verifiedSpec ? 'Resuming verified build' : 'Applying design settings', 40);
  } else {
    if (job.metadata.revise && (await db.query(`SELECT 1 FROM cloud_jobs WHERE project_id = $1 AND status = 'failed'
      AND metadata->>'generationMode' = 'staged' AND NOT EXISTS (SELECT 1 FROM cloud_releases WHERE project_id = $1) LIMIT 1`, [project.id])).rows.length) {
      throw new Error('Retry the staged build before applying this change.');
    }
    const revising = Boolean(job.metadata.revise && project.app_spec);
    // Everything the user has said counts, not just the first prompt (answers, "just do it", extra detail).
    const said = await db.query<{ content: string }>(
      `SELECT message.content FROM cloud_messages message JOIN cloud_conversations conversation ON conversation.id = message.conversation_id
       WHERE conversation.project_id = $1 AND message.role = 'user' ORDER BY message.created_at`, [project.id],
    );
    const notes = said.rows.map((row) => row.content).filter((content) => content !== project.prompt && content !== job.metadata.prompt);
    const brief = refinedSpec ?? (notes.length ? `${project.prompt}\n\nMore from the user (follow these):\n${notes.map((note) => `- ${note}`).join('\n')}` : project.prompt);
    // Ask at most once per project; after that the agents decide and state their assumptions.
    const askedBefore = await db.query("SELECT 1 FROM cloud_jobs WHERE project_id = $1 AND metadata ? 'questions' AND id <> $2 LIMIT 1", [project.id, job.id]);
    const ai = await aiConfigFor(job.metadata.userId as string | undefined);
    let respondingModel = aiModel(ai);
    ai.onModel = (model) => { respondingModel = model; };
    if (ai.provider !== 'mosaic') await think('Planner', `Using your own ${AI_PROVIDERS[ai.provider].label} key (${respondingModel})`);
    const result = await buildApp({
      ai, brief, answers: refinedSpec ? [] : answers, options,
      current: revising ? project.app_spec! : undefined, change: revising ? String(job.metadata.prompt ?? '') : undefined,
      askQuestions: !refinedSpec && !revising && !askedBefore.rows.length && !notes.length && !job.metadata.answers && !job.metadata.skipQuestions,
      customCode: sandboxBuild,
    }, { think, progress: async (percent) => { await db.query('UPDATE cloud_jobs SET progress = $2 WHERE id = $1', [job.id, percent]); } });
    if (result.status === 'needs_input') {
      await pause(result.questions, `Before I build, a few quick questions:\n${result.questions.map((question) => `• ${question.question}`).join('\n')}`);
      return;
    }
    ({ spec, app } = result);
    if (sandboxBuild) {
      await stage('Base app verified. Waiting for sandbox checks', 84);
      await requeue(0, { ...metadata, verifiedSpec: spec, verifiedModel: respondingModel });
      return;
    }
    await db.tx(async (tx) => {
      await tx.query('UPDATE cloud_projects SET app_spec = $2::jsonb, blueprint = $3::jsonb, planner_model = $4, planned_at = now(), updated_at = now() WHERE id = $1', [project.id, JSON.stringify(spec), JSON.stringify(blueprintFromSpec(spec)), respondingModel]);
      await addMessage(tx, project.id, `${spec.summary}\n\nBuilt ${spec.entities.length} entities (${spec.entities.map((entity) => entity.labelPlural).join(', ')}) with ${spec.pages.length} pages, verified with real create/list/edit checks${result.reviewApproved ? ' and approved by the reviewer' : ''}.`);
      await tx.query("UPDATE cloud_jobs SET metadata = metadata || jsonb_build_object('verifiedSpec', $2::jsonb) WHERE id = $1", [job.id, JSON.stringify(spec)]);
    });
  }
  const releaseInput = { projectId: project.id, jobId: job.id, name: project.name, slug: project.slug, spec, app, framework: project.app_framework, theme: project.ui_theme };
  let custom = metadata.verifiedCustom as CustomCode | null | undefined;
  if (sandboxBuild && custom === undefined) {
    const config = await aiConfigFor(metadata.userId);
    const brief = [refinedSpec ?? project.prompt, metadata.revise && metadata.prompt].filter(Boolean).join('\n\nRequested change: ');
    let draft = metadata.customDraft as CustomCode | null | undefined;
    if (draft === undefined) {
      await stage('Designing the custom workflow', 85);
      draft = carriedCode && metadata.reuseBlueprint
        ? carriedCode : await writeCustomCode({ brief, spec, config, previous: carriedCode ?? undefined });
      await requeue(0, { ...metadata, verifiedSpec: spec, customDraft: draft });
      return;
    }
    if (draft && !spec.entities.some((entity) => entity.name === draft.entity)) throw new Error('The existing custom workflow still needs its entity and form.');
    await stage('Verifying the production build in Vercel Sandbox', 87);
    custom = await verifyReleaseInSandbox({
      framework: project.app_framework, baseline: generateProjectFiles(releaseInput), custom: draft,
      render: (candidate) => generateProjectFiles({ ...releaseInput, custom: candidate }),
      repair: (previous, failure) => writeCustomCode({ brief, spec, config, previous, failure }),
      status: (message) => think('Verifier', message),
    });
    await db.tx(async (tx) => {
      await tx.query('UPDATE cloud_projects SET app_spec = $2::jsonb, blueprint = $3::jsonb, planner_model = COALESCE($4, planner_model), planned_at = now(), updated_at = now() WHERE id = $1',
        [project.id, JSON.stringify(spec), JSON.stringify(blueprintFromSpec(spec)), metadata.verifiedModel ?? null]);
      await tx.query("UPDATE cloud_jobs SET metadata = metadata || jsonb_build_object('verifiedCustom', $2::jsonb) WHERE id = $1", [job.id, JSON.stringify(custom)]);
      await addMessage(tx, project.id, custom
        ? 'The production build and custom workflow passed Vercel Sandbox checks. Cloud Preview shows the standard app artifacts. Download the release to try the custom workflow, or use Deliver latest after reviewing the source.'
        : 'The production build, database health and sign-in passed Vercel Sandbox checks.');
    });
  }
  if (job.metadata.generationMode !== 'staged') {
    await think('Verifier', 'Publishing the live preview…');
    await publishToPreview(project, spec, app, job.id);
  }
  await stage('Packaging the release', 90);
  const release = await persistGeneratedRelease(db, { ...releaseInput, custom });
  const connected = await db.query<{ provider: string }>(
    `SELECT DISTINCT connection.provider FROM cloud_provider_connections connection JOIN cloud_projects project ON project.organization_id = connection.organization_id
     WHERE project.id = $1 AND connection.status = 'connected'`, [project.id],
  );
  const autoDeliver = connected.rows.length > 0 && !custom;
  if (autoDeliver) await enqueue('deliver', { releaseId: release.id });
  await db.query("UPDATE cloud_projects SET status = $2, updated_at = now() WHERE id = $1", [project.id, autoDeliver ? 'delivering' : 'ready']);
  await stage(`Release v${release.version} ready`, 100);
};

async function releaseFiles(db: Db, releaseId: string): Promise<{ version: number; files: GeneratedFile[] }> {
  const release = await db.query<{ version: number }>('SELECT version FROM cloud_releases WHERE id = $1', [releaseId]);
  if (!release.rows[0]) throw new Error('The release to deliver no longer exists.');
  const files = await db.query<GeneratedFile>('SELECT path, content, mode FROM cloud_release_files WHERE release_id = $1 ORDER BY path', [releaseId]);
  return { version: release.rows[0].version, files: files.rows };
}

function releaseCustomCode(files: GeneratedFile[]): CustomCode | null {
  const contract = files.find((file) => file.path === 'mosaic/custom-workflow.json');
  const source = files.find((file) => /^(?:lib|apps\/web\/src\/lib\/server)\/custom-workflow\.js$/.test(file.path));
  return contract && source ? { ...JSON.parse(contract.content), source: source.content } : null;
}

async function latestCustomCode(db: Db, projectId: string) {
  const { rows } = await db.query<GeneratedFile>(`SELECT file.path, file.content FROM cloud_release_files file
    WHERE file.release_id = (SELECT id FROM cloud_releases WHERE project_id = $1 AND status = 'ready' ORDER BY version DESC LIMIT 1)
    AND file.path IN ('mosaic/custom-workflow.json', 'lib/custom-workflow.js', 'apps/web/src/lib/server/custom-workflow.js')`, [projectId]);
  return releaseCustomCode(rows);
}

const upgrade: JobHandler = async ({ db, job, stage }) => {
  if (job.metadata.githubCommit) return;
  const project = await loadProject(db, job.project_id);
  const github = await providerToken(db, project.id, 'github');
  if (!github || !project.github_repository) throw new Error('Connect GitHub before retrying this upgrade.');
  const previous = await githubRelease(db, project.id);
  if (!previous || previous.id !== job.metadata.baseReleaseId) throw new Error('The GitHub release changed. Start a new framework upgrade from Source & delivery.');
  const { files: base } = await releaseFiles(db, previous.id);
  const framework = releaseFramework(base);
  const manifestPath = framework === 'nextjs' ? 'lib/mosaic-app.json' : 'apps/web/src/lib/server/mosaic-app.json';
  const specFile = base.find((file) => file.path === 'mosaic/spec.json');
  const manifest = base.find((file) => file.path === manifestPath);
  if (!specFile || !manifest) throw new Error('This release predates framework upgrades. Deliver a current app release first.');

  let releaseId = job.metadata.generatedReleaseId as string | undefined;
  if (!releaseId) {
    await stage('Preparing framework files', 20);
    const isAppFile = (path: string) => path.startsWith('mosaic/') || path === manifestPath || path === 'lib/site.js'
      || /^(?:apps\/web\/src\/lib\/server\/)?entities\//.test(path);
    const generated = generateProjectFiles({
      name: project.name, slug: project.slug, framework, theme: project.ui_theme, projectId: project.id,
      spec: JSON.parse(specFile.content), app: JSON.parse(manifest.content), custom: releaseCustomCode(base),
    });
    const files = [...generated.filter((file) => !isAppFile(file.path)), ...base.filter((file) => isAppFile(file.path))]
      .sort((a, b) => a.path.localeCompare(b.path));
    const release = await persistReleaseFiles(db, { projectId: project.id, jobId: job.id, files, framework, pending: true });
    releaseId = release.id;
  }
  const { files, version } = await releaseFiles(db, releaseId);
  await stage('Pushing framework upgrade to GitHub main', 60);
  const pushed = await pushToGitHub({ token: github.token, repository: project.github_repository, branch: 'main', base, files, message: `Upgrade Mosaic framework (v${version})` });
  await db.tx(async (tx) => {
    await tx.query("UPDATE cloud_releases SET status = 'ready' WHERE id = $1", [releaseId]);
    await tx.query("UPDATE cloud_jobs SET metadata = metadata || jsonb_build_object('releaseId', $2::text, 'githubCommit', $3::text, 'githubBranch', $4::text) WHERE id = $1",
      [job.id, releaseId, pushed.commit, pushed.branch]);
  });
  await stage(`Framework upgrade pushed to main (${pushed.commit.slice(0, 7)})`, 100);
};

/** Per-project secrets for the deployed app, generated once and stored encrypted. */
async function deploySecrets(db: Db, project: ProjectRow): Promise<{ jwtSecret: string; adminEmail: string; adminPassword: string }> {
  if (project.deploy_secret) return JSON.parse(decryptProviderSecret(project.deploy_secret));
  const owner = await db.query<{ email: string }>(
    `SELECT cloud_users.email FROM cloud_users JOIN cloud_memberships ON cloud_memberships.user_id = cloud_users.id
     JOIN cloud_projects ON cloud_projects.organization_id = cloud_memberships.organization_id
     WHERE cloud_projects.id = $1 ORDER BY (cloud_memberships.role = 'owner') DESC, cloud_memberships.created_at LIMIT 1`, [project.id],
  );
  const secrets = { jwtSecret: randomBytes(32).toString('hex'), adminEmail: owner.rows[0]?.email ?? 'admin@mosaic.local', adminPassword: randomBytes(18).toString('base64url') };
  await db.query('UPDATE cloud_projects SET deploy_secret = $2::jsonb WHERE id = $1', [project.id, JSON.stringify(encryptProviderSecret(JSON.stringify(secrets)))]);
  return secrets;
}

const deliver: JobHandler = async ({ db, job, stage, think, enqueue }) => {
  if (job.metadata['queued:vercel-status']) return;
  const project = await loadProject(db, job.project_id);
  const releaseId = String(job.metadata.releaseId);
  const { version, files } = await releaseFiles(db, releaseId);
  const framework = releaseFramework(files);

  // Neon only provisions the database; Mosaic migrates it from the app's own entity metadata.
  let databaseUrl: string | undefined;
  const neon = await providerToken(db, project.id, 'neon');
  if (neon) {
    let secret = project.database_secret;
    if (!secret) {
      await stage('Provisioning Neon PostgreSQL', 15);
      const provisioned = await provisionNeon({ token: neon.token, name: project.slug });
      secret = encryptProviderSecret(provisioned.connectionUri);
      await db.query('UPDATE cloud_projects SET neon_project_id = $2, database_secret = $3::jsonb, updated_at = now() WHERE id = $1', [project.id, provisioned.projectId, JSON.stringify(secret)]);
    }
    databaseUrl = decryptProviderSecret(secret);
  } else if (project.database_secret) {
    databaseUrl = decryptProviderSecret(project.database_secret);
  }

  const github = await providerToken(db, project.id, 'github');
  if (github && !job.metadata.githubCommit) {
    await stage('Committing release to GitHub', 40);
    let repository = project.github_repository;
    if (!repository) {
      repository = await createGitHubRepository({ token: github.token, owner: String(github.metadata.login ?? ''), name: project.slug });
      await db.query('UPDATE cloud_projects SET github_repository = $2, updated_at = now() WHERE id = $1', [project.id, repository]);
    }
    const previous = await githubRelease(db, project.id);
    const base = previous ? (await releaseFiles(db, previous.id)).files : undefined;
    const pushed = await pushToGitHub({ token: github.token, repository, files, base, branch: previous?.branch ?? undefined, message: `Mosaic release v${version}` });
    await db.query("UPDATE cloud_jobs SET metadata = metadata || jsonb_build_object('githubCommit', $2::text, 'githubBranch', $3::text) WHERE id = $1", [job.id, pushed.commit, pushed.branch]);
    await stage(`Committed ${pushed.commit.slice(0, 7)} to ${pushed.repository}`, 60);
  }

  const vercel = await providerToken(db, project.id, 'vercel');
  if (vercel && !databaseUrl) {
    // A Mosaic app on Vercel needs durable PostgreSQL (docs/deployment-vercel.md).
    await think('Verifier', 'Skipped the Vercel deploy: connect Neon so the app gets a PostgreSQL database.');
  }
  if (vercel && databaseUrl) {
    await stage('Deploying to Vercel', 80);
    const secrets = await deploySecrets(db, project);
    let vercelProjectId = project.vercel_project_id;
    if (!vercelProjectId) {
      vercelProjectId = await useVercel(db, vercel, () => createVercelProject({ token: vercel.token, name: project.slug, teamId: vercel.metadata.teamId, framework }));
      await db.query('UPDATE cloud_projects SET vercel_project_id = $2, updated_at = now() WHERE id = $1', [project.id, vercelProjectId]);
    }
    const env = {
      DATABASE_URL: databaseUrl, MOSAIC_JWT_SECRET: secrets.jwtSecret, MOSAIC_DEPLOY_TARGET: 'vercel', AUTH: 'on',
      SEED: 'true', SEED_DEMO: 'false', ADMIN_EMAIL: secrets.adminEmail, ADMIN_PASSWORD: secrets.adminPassword, MOSAIC_DB_POOL_MAX: '2',
    };
    let deploymentId = job.metadata.vercelDeploymentId as string | undefined;
    if (!deploymentId) {
      const deployed = await useVercel(db, vercel, () => deployToVercel({ token: vercel.token, projectId: vercelProjectId, name: project.slug, files, env, teamId: vercel.metadata.teamId }));
      deploymentId = deployed.deploymentId;
      await db.query("UPDATE cloud_jobs SET metadata = metadata || jsonb_build_object('vercelDeploymentId', $2::text) WHERE id = $1", [job.id, deploymentId]);
    }
    await db.query("UPDATE cloud_environments SET status = 'building', updated_at = now() WHERE project_id = $1 AND kind = 'production'", [project.id]);
    await enqueue('vercel-status', { deploymentId, releaseId, framework }, 10);
    await stage('Vercel deployment started', 90);
  } else {
    await db.query("UPDATE cloud_projects SET status = 'ready', updated_at = now() WHERE id = $1", [project.id]);
  }
};

const vercelStatus: JobHandler = async ({ db, job, stage, think, requeue }) => {
  const vercel = await providerToken(db, job.project_id, 'vercel');
  if (!vercel) throw new Error('Vercel was disconnected before the deployment finished.');
  const status = await useVercel(db, vercel, () => vercelDeploymentStatus(vercel.token, String(job.metadata.deploymentId), vercel.metadata.teamId));
  if (status.state === 'READY') {
    // Artifact changes (entities, forms, pages) reach a live app through its API, without waiting for a rebuild.
    const project = await loadProject(db, job.project_id);
    const next = job.metadata.framework === 'nextjs';
    if (next && (!status.url || !project.deploy_secret)) throw new Error('Vercel did not return a usable Next.js deployment.');
    if (status.url && project.deploy_secret && (job.metadata.releaseId || project.app_spec)) {
      try {
        const files = job.metadata.releaseId ? (await releaseFiles(db, String(job.metadata.releaseId))).files : [];
        const manifest = files.find((file) => file.path === (next ? 'lib/mosaic-app.json' : 'apps/web/src/lib/server/mosaic-app.json'));
        const app = manifest ? JSON.parse(manifest.content) as CompiledApp : compileSpec(project.app_spec!);
        if (next) {
          const health = await httpCaller(status.url, '')('GET', '/api/health');
          if (health.status !== 200 || health.body?.data?.db !== true) throw new Error('The deployed Next.js API could not connect to the database.');
        }
        const secrets = JSON.parse(decryptProviderSecret(project.deploy_secret)) as { adminEmail: string; adminPassword: string };
        const token = await loginToken(httpCaller(status.url, ''), secrets.adminEmail, secrets.adminPassword);
        const applied = await applyApp(httpCaller(status.url, token), app, { allowDestructive: false });
        if (next && applied.errors.length) throw new Error(applied.errors[0]);
        await think('Verifier', applied.errors.length ? `Live app API update had problems: ${applied.errors[0]}` : 'Published the latest pages and data model to the live app.');
      } catch (cause) {
        if (next) throw cause;
        await think('Verifier', `Could not update the live app through its API: ${cause instanceof Error ? cause.message : cause}`);
      }
    }
    await db.query("UPDATE cloud_environments SET status = 'ready', url = $2, updated_at = now() WHERE project_id = $1 AND kind = 'production'", [job.project_id, status.url]);
    await db.query("UPDATE cloud_projects SET status = 'ready', updated_at = now() WHERE id = $1", [job.project_id]);
    await stage(`Deployed to ${status.url}`, 100);
  } else if (status.state === 'ERROR' || status.state === 'CANCELED') {
    throw new Error(`Vercel deployment ${status.state.toLowerCase()}${status.error ? `: ${status.error}` : ''}`);
  } else {
    const polls = Number(job.metadata.polls ?? 0);
    if (polls >= 90) throw new Error('The Vercel deployment did not finish within 15 minutes.');
    await stage(`Vercel build ${status.state.toLowerCase()}`, 95);
    await requeue(10, { ...job.metadata, polls: polls + 1 });
  }
};

const deleteProject: JobHandler = async ({ db, job, stage }) => {
  const userId = String(job.metadata.userId ?? '');
  const { rows: [workspace] } = await db.query<{ id: string }>(`SELECT project.organization_id AS id FROM cloud_projects project
    JOIN cloud_memberships membership ON membership.organization_id = project.organization_id
    WHERE project.id = $1 AND membership.user_id = $2 AND membership.role IN ('owner', 'admin')`, [job.project_id, userId]);
  if (!workspace) throw new Error('A workspace owner or admin must retry this deletion.');
  const project = await loadProject(db, job.project_id);
  const resources = { github: project.github_repository, vercel: project.vercel_project_id, neon: project.neon_project_id };
  const targets = job.metadata.targets as Partial<Record<Provider, string>>;
  for (const [index, provider] of (['vercel', 'github', 'neon'] as const).entries()) {
    const target = targets[provider];
    if (!target || !resources[provider]) continue;
    if (resources[provider] !== target) throw new Error(`The attached ${provider} resource changed. Confirm deletion again.`);
    const connection = await providerToken(db, project.id, provider);
    if (!connection) throw new Error(`Connect ${provider === 'github' ? 'GitHub' : provider === 'vercel' ? 'Vercel' : 'Neon'} in Settings and retry deletion.`);
    await stage(`Deleting ${provider === 'github' ? 'the GitHub repository' : provider === 'vercel' ? 'the Vercel project' : 'the Neon database'}`, 15 + index * 25);
    const remove = () => deleteProviderResource({ provider, token: connection.token, teamId: connection.metadata.teamId, target });
    if (provider === 'vercel') await useVercel(db, connection, remove);
    else await remove();
    await db.tx(async (tx) => {
      if (provider === 'github') await tx.query('UPDATE cloud_projects SET github_repository = NULL WHERE id = $1', [project.id]);
      else if (provider === 'neon') await tx.query('UPDATE cloud_projects SET neon_project_id = NULL, database_secret = NULL WHERE id = $1', [project.id]);
      else {
        await tx.query('UPDATE cloud_projects SET vercel_project_id = NULL WHERE id = $1', [project.id]);
        await tx.query("UPDATE cloud_environments SET status = 'not_configured', url = NULL WHERE project_id = $1 AND kind = 'production'", [project.id]);
      }
    });
  }
  await db.tx((tx) => removeProjectData(tx, project.id, workspace.id, userId, Object.keys(targets)));
  void discardPreview(project.id);
};

const HANDLERS: Record<JobKind, JobHandler> = { generate, deliver, 'vercel-status': vercelStatus, delete: deleteProject, upgrade };
