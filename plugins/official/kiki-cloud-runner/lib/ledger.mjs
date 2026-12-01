import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_COOLDOWN_MS = 60 * 60 * 1000;

const RUN_COLUMNS = [
  'run_id',
  'work_key',
  'payload_hash',
  'runner',
  'transport',
  'mode',
  'account_id',
  'ego_profile',
  'repo',
  'base_ref',
  'base_sha',
  'target_branch',
  'attempts',
  'brief_file',
  'pr_url',
  'external_id',
  'session_url',
  'status',
  'output_kind',
  'summary',
  'preview_url',
  'artifact_paths',
  'remote_terminated',
  'last_checked_at',
  'created_at',
  'updated_at',
];

function hydrateRun(row) {
  if (!row) return null;
  let artifactPaths = [];
  if (typeof row.artifact_paths === 'string' && row.artifact_paths) {
    try {
      const parsed = JSON.parse(row.artifact_paths);
      if (Array.isArray(parsed)) artifactPaths = parsed;
    } catch {
      artifactPaths = [];
    }
  }
  return {
    run_id: row.run_id,
    work_key: row.work_key,
    payload_hash: row.payload_hash,
    runner: row.runner,
    transport: row.transport,
    mode: row.mode,
    account_id: row.account_id ?? null,
    ego_profile: row.ego_profile ?? null,
    repo: row.repo ?? null,
    base_ref: row.base_ref ?? null,
    base_sha: row.base_sha ?? null,
    target_branch: row.target_branch ?? null,
    attempts: Number(row.attempts ?? 1),
    brief_file: row.brief_file ?? null,
    pr_url: row.pr_url ?? null,
    external_id: row.external_id ?? null,
    session_url: row.session_url ?? null,
    status: row.status,
    output_kind: row.output_kind,
    summary: row.summary ?? null,
    preview_url: row.preview_url ?? null,
    artifact_paths: artifactPaths,
    remote_terminated: Boolean(row.remote_terminated),
    last_checked_at: row.last_checked_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function hydrateHold(row) {
  if (!row) return null;
  return {
    runner: row.runner,
    account_id: row.account_id,
    limited_until: row.limited_until,
    limited_at: row.limited_at,
    reason: row.reason ?? null,
  };
}

export class CloudRunnerLedger {
  constructor(dbPath) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        work_key TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        runner TEXT NOT NULL,
        transport TEXT NOT NULL,
        mode TEXT NOT NULL,
        account_id TEXT,
        ego_profile TEXT,
        repo TEXT,
        base_ref TEXT,
        base_sha TEXT,
        target_branch TEXT,
        attempts INTEGER NOT NULL DEFAULT 1,
        brief_file TEXT,
        pr_url TEXT,
        external_id TEXT,
        session_url TEXT,
        status TEXT NOT NULL,
        output_kind TEXT NOT NULL DEFAULT 'none',
        summary TEXT,
        preview_url TEXT,
        artifact_paths TEXT,
        remote_terminated INTEGER NOT NULL DEFAULT 0,
        last_checked_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(runner, work_key)
      );

      CREATE INDEX IF NOT EXISTS idx_runs_updated_at ON runs(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runs_runner_status ON runs(runner, status);

      CREATE TABLE IF NOT EXISTS account_holds (
        runner TEXT NOT NULL,
        account_id TEXT NOT NULL,
        limited_until TEXT NOT NULL,
        limited_at TEXT NOT NULL,
        reason TEXT,
        PRIMARY KEY (runner, account_id)
      );
    `);
  }

  close() {
    this.db.close();
  }

  getRunById(runId) {
    const row = this.db.prepare(`SELECT ${RUN_COLUMNS.join(', ')} FROM runs WHERE run_id = ?`).get(runId);
    return hydrateRun(row);
  }

  getRunByWorkKey(runner, workKey) {
    const row = this.db.prepare(`SELECT ${RUN_COLUMNS.join(', ')} FROM runs WHERE runner = ? AND work_key = ?`).get(runner, workKey);
    return hydrateRun(row);
  }

  insertRun(record) {
    const artifactPaths = Array.isArray(record.artifact_paths) ? JSON.stringify(record.artifact_paths) : null;
    this.db.prepare(`
      INSERT INTO runs (
        run_id, work_key, payload_hash, runner, transport, mode,
        account_id, ego_profile, repo, base_ref, base_sha, target_branch,
        attempts, brief_file, pr_url, external_id, session_url,
        status, output_kind, summary, preview_url, artifact_paths,
        remote_terminated, last_checked_at, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?
      )
    `).run(
      record.run_id,
      record.work_key,
      record.payload_hash,
      record.runner,
      record.transport,
      record.mode,
      record.account_id ?? null,
      record.ego_profile ?? null,
      record.repo ?? null,
      record.base_ref ?? null,
      record.base_sha ?? null,
      record.target_branch ?? null,
      record.attempts ?? 1,
      record.brief_file ?? null,
      record.pr_url ?? null,
      record.external_id ?? null,
      record.session_url ?? null,
      record.status,
      record.output_kind ?? 'none',
      record.summary ?? null,
      record.preview_url ?? null,
      artifactPaths,
      record.remote_terminated ? 1 : 0,
      record.last_checked_at ?? null,
      record.created_at,
      record.updated_at,
    );
    return this.getRunById(record.run_id);
  }

  updateRun(runId, patch) {
    const allowed = new Set([
      'account_id',
      'ego_profile',
      'base_sha',
      'target_branch',
      'attempts',
      'brief_file',
      'pr_url',
      'external_id',
      'session_url',
      'status',
      'output_kind',
      'summary',
      'preview_url',
      'artifact_paths',
      'remote_terminated',
      'last_checked_at',
      'updated_at',
    ]);
    const assignments = [];
    const values = [];
    for (const [key, value] of Object.entries(patch)) {
      if (!allowed.has(key) || value === undefined) continue;
      assignments.push(`${key} = ?`);
      if (key === 'artifact_paths') {
        values.push(Array.isArray(value) ? JSON.stringify(value) : null);
      } else if (key === 'remote_terminated') {
        values.push(value ? 1 : 0);
      } else {
        values.push(value);
      }
    }
    if (assignments.length === 0) return this.getRunById(runId);
    values.push(runId);
    this.db.prepare(`UPDATE runs SET ${assignments.join(', ')} WHERE run_id = ?`).run(...values);
    return this.getRunById(runId);
  }

  listRuns({ runIds, runner, status, limit = 20 } = {}) {
    const where = [];
    const params = [];

    if (Array.isArray(runIds) && runIds.length > 0) {
      where.push(`run_id IN (${runIds.map(() => '?').join(', ')})`);
      params.push(...runIds);
    }
    if (runner) {
      where.push('runner = ?');
      params.push(runner);
    }
    if (status) {
      where.push('status = ?');
      params.push(status);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const clampedLimit = Math.max(1, Math.min(100, Number(limit) || 20));
    params.push(clampedLimit);

    const rows = this.db.prepare(
      `SELECT ${RUN_COLUMNS.join(', ')} FROM runs ${whereClause} ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
    ).all(...params);
    return rows.map(hydrateRun);
  }

  setAccountHold({ runner, accountId, limitedAt, limitedUntil, reason }) {
    this.db.prepare(`
      INSERT INTO account_holds (runner, account_id, limited_until, limited_at, reason)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(runner, account_id) DO UPDATE SET
        limited_until = excluded.limited_until,
        limited_at = excluded.limited_at,
        reason = excluded.reason
    `).run(runner, accountId, limitedUntil, limitedAt, reason ?? 'quota_exhausted');
    return this.getAccountHold(runner, accountId);
  }

  getAccountHold(runner, accountId) {
    const row = this.db.prepare(
      'SELECT runner, account_id, limited_until, limited_at, reason FROM account_holds WHERE runner = ? AND account_id = ?',
    ).get(runner, accountId);
    return hydrateHold(row);
  }

  clearAccountHoldIfOlder(runner, accountId, startedAtIso) {
    this.db.prepare(
      'DELETE FROM account_holds WHERE runner = ? AND account_id = ? AND limited_at < ?',
    ).run(runner, accountId, startedAtIso);
  }

  listActiveHolds(nowIso, runner = null) {
    const sql = runner
      ? 'SELECT runner, account_id, limited_until, limited_at, reason FROM account_holds WHERE runner = ? AND limited_until > ? ORDER BY limited_until ASC'
      : 'SELECT runner, account_id, limited_until, limited_at, reason FROM account_holds WHERE limited_until > ? ORDER BY limited_until ASC';
    const rows = runner ? this.db.prepare(sql).all(runner, nowIso) : this.db.prepare(sql).all(nowIso);
    return rows.map(hydrateHold);
  }
}
