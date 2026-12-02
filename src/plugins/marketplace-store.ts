import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { MAX_PLUGIN_PACKAGE_BYTES, type PluginBundle } from './schema.js';
import { reviewPluginBundle } from './marketplace-review.js';
import { compareVersions } from './version.js';

export type MarketplaceSubmissionStatus = 'reviewing' | 'pending_owner' | 'approved' | 'rejected' | 'review_failed';
export type MarketplaceSource = 'community' | 'builtin';

export interface MarketplaceAiReview {
  decision: 'approve' | 'reject' | 'needs_changes';
  risk: 'low' | 'medium' | 'high';
  reasons: string[];
  summary: string;
  reviewedAt: number;
}

export interface MarketplaceSubmission {
  id: string;
  pluginId: string;
  version: string;
  name: string;
  description: string;
  author: string | null;
  kinds: Array<'skill' | 'mcp'>;
  packageJson: string;
  packageSha256: string;
  packageSize: number;
  toolCount: number;
  requiredEnv: string[];
  status: MarketplaceSubmissionStatus;
  source: MarketplaceSource;
  submitter: string | null;
  submitterIpHash: string | null;
  deterministicIssues: string[];
  aiReview: MarketplaceAiReview | null;
  ownerNote: string | null;
  createdAt: number;
  updatedAt: number;
  reviewedAt: number | null;
  approvedAt: number | null;
}

export interface SubmitPluginInput {
  bundle: PluginBundle;
  raw: string;
  sha256: string;
  sizeBytes: number;
  submitter?: string;
  submitterIpHash?: string;
  source?: MarketplaceSource;
}

interface SubmissionRow {
  submission_id: string;
  plugin_id: string;
  version: string;
  name: string;
  description: string;
  author: string | null;
  kinds_json: string;
  package_json: string;
  package_sha256: string;
  package_size: number;
  tool_count: number;
  required_env_json: string;
  status: MarketplaceSubmissionStatus;
  source: MarketplaceSource;
  submitter: string | null;
  submitter_ip_hash: string | null;
  deterministic_issues_json: string;
  ai_review_json: string | null;
  owner_note: string | null;
  created_at: number;
  updated_at: number;
  reviewed_at: number | null;
  approved_at: number | null;
}

const SUBMISSION_SUMMARY_COLUMNS = `
  submission_id,plugin_id,version,name,description,author,kinds_json,package_sha256,package_size,
  tool_count,required_env_json,status,source,submitter,submitter_ip_hash,deterministic_issues_json,
  ai_review_json,owner_note,created_at,updated_at,reviewed_at,approved_at
`;

function decodeSubmissionCursor(cursor: string | undefined): { createdAt: number; id: string } | null {
  if (!cursor) return null;
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const separator = decoded.lastIndexOf('|');
    if (separator <= 0) throw new Error('invalid_cursor');
    const createdAt = Number(decoded.slice(0, separator));
    const id = decoded.slice(separator + 1);
    if (!Number.isSafeInteger(createdAt) || createdAt < 0 || !/^[A-Za-z0-9-]{1,80}$/.test(id)) throw new Error('invalid_cursor');
    return { createdAt, id };
  } catch { throw new Error('invalid_cursor'); }
}

function encodeSubmissionCursor(row: SubmissionRow): string {
  return Buffer.from(`${row.created_at}|${row.submission_id}`).toString('base64url');
}

function parseJson<T>(value: string, fallback: T): T {
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function canonicalBundleJson(bundle: PluginBundle): string {
  return JSON.stringify(bundle);
}

function canonicalBundleSha256(bundle: PluginBundle): string {
  return createHash('sha256').update(canonicalBundleJson(bundle)).digest('hex');
}

function mapRow(row: SubmissionRow): MarketplaceSubmission {
  return {
    id: row.submission_id,
    pluginId: row.plugin_id,
    version: row.version,
    name: row.name,
    description: row.description,
    author: row.author,
    kinds: parseJson(row.kinds_json, []),
    packageJson: row.package_json ?? '',
    packageSha256: row.package_sha256,
    packageSize: row.package_size,
    toolCount: row.tool_count,
    requiredEnv: parseJson(row.required_env_json, []),
    status: row.status,
    source: row.source,
    submitter: row.submitter,
    submitterIpHash: row.submitter_ip_hash,
    deterministicIssues: parseJson(row.deterministic_issues_json, []),
    aiReview: row.ai_review_json ? parseJson(row.ai_review_json, null) : null,
    ownerNote: row.owner_note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    reviewedAt: row.reviewed_at,
    approvedAt: row.approved_at,
  };
}

export class PluginMarketplaceStore {
  constructor(private readonly db: Database.Database) {}

  submit(input: SubmitPluginInput): MarketplaceSubmission {
    const actualSha = createHash('sha256').update(input.raw).digest('hex');
    const actualSize = Buffer.byteLength(input.raw);
    if (actualSha !== input.sha256 || actualSize !== input.sizeBytes) {
      throw new Error('plugin_package_hash_mismatch');
    }
    const canonical = canonicalBundleJson(input.bundle);
    const packageSha256 = createHash('sha256').update(canonical).digest('hex');
    const packageSize = Buffer.byteLength(canonical);
    if (packageSize > MAX_PLUGIN_PACKAGE_BYTES) throw new Error('plugin_package_too_large');
    const review = reviewPluginBundle(input.bundle);
    const now = Date.now();
    const id = crypto.randomUUID();
    const status: MarketplaceSubmissionStatus = review.ok ? 'reviewing' : 'rejected';
    this.db.prepare(`
      INSERT INTO plugin_market_submissions (
        submission_id,plugin_id,version,name,description,author,kinds_json,package_json,
        package_sha256,package_size,tool_count,required_env_json,status,source,submitter,submitter_ip_hash,
        deterministic_issues_json,created_at,updated_at,reviewed_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id,
      input.bundle.manifest.id,
      input.bundle.manifest.version,
      input.bundle.manifest.name,
      input.bundle.manifest.description,
      input.bundle.manifest.author ?? null,
      JSON.stringify(input.bundle.manifest.permissions),
      canonical,
      packageSha256,
      packageSize,
      input.bundle.manifest.skills.length + input.bundle.manifest.mcpServers.length,
      JSON.stringify(review.requiredEnv),
      status,
      input.source ?? 'community',
      input.submitter ?? null,
      input.submitterIpHash ?? null,
      JSON.stringify(review.issues),
      now,
      now,
      review.ok ? null : now,
    );
    return this.getSubmission(id)!;
  }

  publishBuiltin(input: Omit<SubmitPluginInput, 'source' | 'submitter'>): 'inserted' | 'exists' | 'rejected' {
    return this.db.transaction(() => {
      const existing = this.db.prepare(`
        SELECT submission_id FROM plugin_market_submissions
        WHERE source = 'builtin' AND plugin_id = ? AND version = ? AND package_sha256 = ?
        ORDER BY created_at DESC LIMIT 1
      `).get(input.bundle.manifest.id, input.bundle.manifest.version, canonicalBundleSha256(input.bundle)) as { submission_id: string } | undefined;
      if (existing) {
        const current = this.getSubmission(existing.submission_id);
        if (!current || current.status === 'approved' || current.status === 'rejected') return current?.status === 'rejected' ? 'rejected' : 'exists';
        if (current.status === 'reviewing') {
          this.updateAiReview(current.id, {
            decision: 'approve',
            risk: 'low',
            reasons: ['Checked-in example reviewed with the source tree.'],
            summary: 'Owner-approved built-in example.',
            reviewedAt: Date.now(),
          });
        }
        if (current.status === 'pending_owner' || this.getSubmission(current.id)?.status === 'pending_owner') {
          this.approve(current.id, 'Seeded from checked-in marketplace');
          return 'inserted';
        }
        return 'exists';
      }
      const submission = this.submit({ ...input, source: 'builtin', submitter: 'NyatBot builtin' });
      if (submission.status === 'rejected') return 'rejected';
      this.updateAiReview(submission.id, {
        decision: 'approve',
        risk: 'low',
        reasons: ['Checked-in example reviewed with the source tree.'],
        summary: 'Owner-approved built-in example.',
        reviewedAt: Date.now(),
      });
      this.approve(submission.id, 'Seeded from checked-in marketplace');
      return 'inserted';
    }).immediate();
  }

  getSubmission(id: string): MarketplaceSubmission | null {
    const row = this.db.prepare('SELECT * FROM plugin_market_submissions WHERE submission_id = ?').get(id) as SubmissionRow | undefined;
    return row ? mapRow(row) : null;
  }

  getSubmissionSummary(id: string): MarketplaceSubmission | null {
    const row = this.db.prepare(`SELECT ${SUBMISSION_SUMMARY_COLUMNS} FROM plugin_market_submissions WHERE submission_id = ?`).get(id) as SubmissionRow | undefined;
    return row ? mapRow(row) : null;
  }

  listSubmissions(status?: MarketplaceSubmissionStatus | 'all'): MarketplaceSubmission[] {
    const rows = status && status !== 'all'
      ? this.db.prepare(`SELECT ${SUBMISSION_SUMMARY_COLUMNS} FROM plugin_market_submissions WHERE status = ? ORDER BY created_at DESC LIMIT 200`).all(status) as SubmissionRow[]
      : this.db.prepare(`SELECT ${SUBMISSION_SUMMARY_COLUMNS} FROM plugin_market_submissions ORDER BY created_at DESC LIMIT 200`).all() as SubmissionRow[];
    return rows.map(mapRow);
  }

  listSubmissionsPage(status: MarketplaceSubmissionStatus | 'all', limit: number, cursor?: string): {
    submissions: MarketplaceSubmission[];
    nextCursor: string | null;
  } {
    const safeLimit = Math.max(1, Math.min(Math.trunc(limit) || 50, 100));
    const decoded = decodeSubmissionCursor(cursor);
    const conditions: string[] = [];
    const args: Array<string | number> = [];
    if (status !== 'all') {
      conditions.push('status = ?');
      args.push(status);
    }
    if (decoded) {
      conditions.push('(created_at < ? OR (created_at = ? AND submission_id < ?))');
      args.push(decoded.createdAt, decoded.createdAt, decoded.id);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    args.push(safeLimit + 1);
    const rows = this.db.prepare(`
      SELECT ${SUBMISSION_SUMMARY_COLUMNS} FROM plugin_market_submissions
      ${where}
      ORDER BY created_at DESC, submission_id DESC
      LIMIT ?
    `).all(...args) as SubmissionRow[];
    const hasMore = rows.length > safeLimit;
    const page = rows.slice(0, safeLimit);
    return {
      submissions: page.map(mapRow),
      nextCursor: hasMore && page.length > 0 ? encodeSubmissionCursor(page[page.length - 1]!) : null,
    };
  }

  updateAiReview(id: string, review: MarketplaceAiReview): MarketplaceSubmission {
    const current = this.getSubmission(id);
    if (!current) throw new Error('plugin_submission_not_found');
    if (current.status !== 'reviewing') throw new Error('plugin_submission_not_reviewing');
    const status: MarketplaceSubmissionStatus = review.decision === 'approve' ? 'pending_owner' : 'rejected';
    const now = Date.now();
    const result = this.db.prepare(`
      UPDATE plugin_market_submissions
      SET ai_review_json = ?, status = ?, reviewed_at = ?, updated_at = ?
      WHERE submission_id = ? AND status = 'reviewing'
    `).run(JSON.stringify(review), status, now, now, id);
    if (result.changes !== 1) throw new Error('plugin_submission_not_reviewing');
    return this.getSubmission(id)!;
  }

  markReviewFailed(id: string, reason: string): MarketplaceSubmission {
    const current = this.getSubmission(id);
    if (!current) throw new Error('plugin_submission_not_found');
    if (current.status !== 'reviewing') throw new Error('plugin_submission_not_reviewing');
    const now = Date.now();
    const result = this.db.prepare(`
      UPDATE plugin_market_submissions
      SET status = 'review_failed', owner_note = ?, reviewed_at = ?, updated_at = ?
      WHERE submission_id = ? AND status = 'reviewing'
    `).run(reason.slice(0, 500), now, now, id);
    if (result.changes !== 1) throw new Error('plugin_submission_not_reviewing');
    return this.getSubmission(id)!;
  }

  retryAiReview(id: string): MarketplaceSubmission {
    const current = this.getSubmission(id);
    if (!current) throw new Error('plugin_submission_not_found');
    if (current.status !== 'review_failed' && current.status !== 'reviewing') throw new Error('plugin_submission_not_retryable');
    const now = Date.now();
    const result = this.db.prepare(`
      UPDATE plugin_market_submissions
      SET status = 'reviewing', ai_review_json = NULL, owner_note = NULL, reviewed_at = NULL, updated_at = ?
      WHERE submission_id = ? AND status IN ('review_failed','reviewing')
    `).run(now, id);
    if (result.changes !== 1) throw new Error('plugin_submission_not_retryable');
    return this.getSubmission(id)!;
  }

  approve(id: string, note = ''): MarketplaceSubmission {
    return this.db.transaction(() => {
      const current = this.getSubmission(id);
      if (!current) throw new Error('plugin_submission_not_found');
      if (current.status === 'approved') throw new Error('plugin_submission_already_approved');
      if (current.status !== 'pending_owner' || current.aiReview?.decision !== 'approve' || current.deterministicIssues.length > 0) {
        throw new Error('plugin_ai_review_required');
      }
      const approved = this.getApprovedPackage(current.pluginId);
      if (approved && compareVersions(current.version, approved.version) <= 0) {
        throw new Error('plugin_version_regression');
      }
      const now = Date.now();
      this.db.prepare("UPDATE plugin_market_submissions SET is_latest_approved = 0 WHERE plugin_id = ? AND status = 'approved'").run(current.pluginId);
      this.db.prepare(`
        UPDATE plugin_market_submissions
        SET status = 'approved', is_latest_approved = 1, owner_note = ?, approved_at = ?, updated_at = ?
        WHERE submission_id = ?
      `).run(note.slice(0, 500) || null, now, now, id);
      return this.getSubmission(id)!;
    }).immediate();
  }

  reject(id: string, note: string): MarketplaceSubmission {
    return this.db.transaction(() => {
      const current = this.getSubmission(id);
      if (!current) throw new Error('plugin_submission_not_found');
      if (current.status === 'approved') throw new Error('plugin_submission_already_approved');
      if (current.status === 'rejected') return current;
      const now = Date.now();
      const result = this.db.prepare(`
        UPDATE plugin_market_submissions
        SET status = 'rejected', owner_note = ?, reviewed_at = ?, updated_at = ?
        WHERE submission_id = ? AND status IN ('reviewing','pending_owner','review_failed')
      `).run(note.slice(0, 500) || 'Rejected by owner', now, now, id);
      if (result.changes !== 1) throw new Error('plugin_submission_already_approved');
      return this.getSubmission(id)!;
    }).immediate();
  }

  listApproved(limit = 1000): MarketplaceSubmission[] {
    const safeLimit = Math.max(0, Math.trunc(limit));
    const rows = this.db.prepare(`
      SELECT ${SUBMISSION_SUMMARY_COLUMNS} FROM plugin_market_submissions
      WHERE status = 'approved' AND is_latest_approved = 1
      ORDER BY name, plugin_id
      LIMIT ?
    `).all(safeLimit) as SubmissionRow[];
    return rows.map(mapRow);
  }

  listApprovedPage(options: { q?: string; kind?: string; cursor?: string; limit: number }): {
    submissions: MarketplaceSubmission[];
    nextCursor: string | null;
  } {
    const limit = Math.max(1, Math.min(Math.trunc(options.limit) || 24, 50));
    const conditions = ["status = 'approved'", 'is_latest_approved = 1'];
    const args: Array<string | number> = [];
    if (options.cursor) {
      conditions.push('plugin_id > ?');
      args.push(options.cursor);
    }
    if (options.kind && options.kind !== 'all') {
      conditions.push('instr(kinds_json, ?) > 0');
      args.push(`"${options.kind}"`);
    }
    if (options.q) {
      conditions.push(`(instr(lower(plugin_id), ?) > 0 OR instr(lower(name), ?) > 0 OR instr(lower(description), ?) > 0 OR instr(lower(COALESCE(author, '')), ?) > 0)`);
      const q = options.q.toLowerCase();
      args.push(q, q, q, q);
    }
    args.push(limit + 1);
    const rows = this.db.prepare(`
      SELECT ${SUBMISSION_SUMMARY_COLUMNS} FROM plugin_market_submissions
      WHERE ${conditions.join(' AND ')}
      ORDER BY plugin_id
      LIMIT ?
    `).all(...args) as SubmissionRow[];
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    return {
      submissions: page.map(mapRow),
      nextCursor: hasMore && page.length > 0 ? page[page.length - 1]!.plugin_id : null,
    };
  }

  getApproved(pluginId: string): MarketplaceSubmission | null {
    const row = this.db.prepare(`
      SELECT ${SUBMISSION_SUMMARY_COLUMNS} FROM plugin_market_submissions
      WHERE plugin_id = ? AND status = 'approved' AND is_latest_approved = 1
      LIMIT 1
    `).get(pluginId) as SubmissionRow | undefined;
    return row ? mapRow(row) : null;
  }

  getApprovedPackage(pluginId: string, version?: string): MarketplaceSubmission | null {
    if (!version) {
      const latest = this.getApproved(pluginId);
      return latest ? this.getApprovedPackage(pluginId, latest.version) : null;
    }
    const row = this.db.prepare(`
      SELECT * FROM plugin_market_submissions
      WHERE plugin_id = ? AND version = ? AND status = 'approved'
      ORDER BY approved_at DESC LIMIT 1
    `).get(pluginId, version) as SubmissionRow | undefined;
    return row ? mapRow(row) : null;
  }
}
