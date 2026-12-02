import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { PluginMarketplaceStore } from '../../../src/plugins/marketplace-store.js';
import { pluginBundleSchema } from '../../../src/plugins/schema.js';

function fixtureBundle(id = 'market-test', version = '1.0.0') {
  return pluginBundleSchema.parse({
    schemaVersion: 1,
    manifest: {
      schemaVersion: 1,
      id,
      name: 'Market Test',
      version,
      description: 'A benign data-only marketplace test plugin.',
      author: 'Tests',
      permissions: ['skill'],
      skills: [{
        name: 'MARKET_TEST',
        description: 'Return a fixed JSON response for marketplace tests.',
        parameters: {},
        trusted: false,
        execute: { type: 'http', method: 'GET', url: 'https://example.com/data.json' },
      }],
      mcpServers: [],
    },
  });
}

function setup() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(readFileSync(resolve(process.cwd(), 'migrations/0137_plugin_marketplace.sql'), 'utf8'));
  db.exec(readFileSync(resolve(process.cwd(), 'migrations/0138_plugin_marketplace_catalog.sql'), 'utf8'));
  return { db, store: new PluginMarketplaceStore(db) };
}

function submit(store: PluginMarketplaceStore, id = 'market-test', version = '1.0.0') {
  const bundle = fixtureBundle(id, version);
  const raw = JSON.stringify(bundle);
  const sha256 = createHash('sha256').update(raw).digest('hex');
  return store.submit({ bundle, raw, sha256, sizeBytes: Buffer.byteLength(raw), submitter: 'tester' });
}

describe('PluginMarketplaceStore', () => {
  it('publishes only after deterministic review, AI approval, and owner approval', () => {
    const { db, store } = setup();
    const submission = submit(store);

    expect(submission.status).toBe('reviewing');
    expect(store.listApproved()).toEqual([]);
    expect(store.getApprovedPackage('market-test', '1.0.0')).toBeNull();

    expect(() => store.approve(submission.id, 'not yet reviewed')).toThrow(/ai.?review/i);
    store.updateAiReview(submission.id, {
      decision: 'approve',
      risk: 'low',
      reasons: ['Data-only HTTPS skill with no sensitive access.'],
      summary: 'Safe to publish.',
      reviewedAt: Date.now(),
    });
    expect(store.getSubmission(submission.id)?.status).toBe('pending_owner');
    const approved = store.approve(submission.id, 'Looks good');
    expect(approved.status).toBe('approved');
    expect(store.listApproved().map((entry) => entry.pluginId)).toEqual(['market-test']);
    expect(store.getApprovedPackage('market-test', '1.0.0')?.packageSha256).toBe(submission.packageSha256);
    db.close();
  });

  it('keeps the previous approved version public until a newer version is approved', () => {
    const { db, store } = setup();
    const first = submit(store, 'market-test', '1.0.0');
    store.updateAiReview(first.id, {
      decision: 'approve', risk: 'low', reasons: [], summary: 'Safe.', reviewedAt: Date.now(),
    });
    store.approve(first.id, 'ok');

    const second = submit(store, 'market-test', '1.1.0');
    expect(store.listApproved()[0]?.version).toBe('1.0.0');
    store.updateAiReview(second.id, {
      decision: 'approve', risk: 'low', reasons: [], summary: 'Safe.', reviewedAt: Date.now(),
    });
    store.approve(second.id, 'ok');
    expect(store.listApproved()[0]?.version).toBe('1.1.0');
    expect(store.getApprovedPackage('market-test', '1.0.0')?.packageJson).toContain('1.0.0');
    db.close();
  });

  it('rejects owner approval that would move the public catalog to an older version', () => {
    const { db, store } = setup();
    const current = submit(store, 'market-test', '1.1.0');
    store.updateAiReview(current.id, {
      decision: 'approve', risk: 'low', reasons: [], summary: 'Safe.', reviewedAt: Date.now(),
    });
    store.approve(current.id, 'ok');

    const older = submit(store, 'market-test', '1.0.1');
    store.updateAiReview(older.id, {
      decision: 'approve', risk: 'low', reasons: [], summary: 'Safe.', reviewedAt: Date.now(),
    });
    expect(() => store.approve(older.id, 'ok')).toThrow(/version/i);
    expect(store.listApproved()[0]?.version).toBe('1.1.0');
    db.close();
  });

  it('selects the greatest approved SemVer even when timestamps tie or are out of order', () => {
    const { db, store } = setup();
    const now = 1_800_000_000_000;
    const high = submit(store, 'market-test', '2.0.0');
    store.updateAiReview(high.id, {
      decision: 'approve', risk: 'low', reasons: [], summary: 'Safe.', reviewedAt: now,
    });
    store.approve(high.id, 'ok');
    const low = submit(store, 'market-test', '1.1.0');
    store.updateAiReview(low.id, {
      decision: 'approve', risk: 'low', reasons: [], summary: 'Safe.', reviewedAt: now,
    });
    db.prepare("UPDATE plugin_market_submissions SET status = 'approved', approved_at = ? WHERE submission_id = ?")
      .run(now, low.id);

    expect(store.listApproved()[0]?.version).toBe('2.0.0');
    expect(store.getApproved('market-test')?.version).toBe('2.0.0');
    expect(store.getApprovedPackage('market-test')?.version).toBe('2.0.0');
    db.close();
  });

  it('deduplicates approved versions before applying the public result cap', () => {
    const { db, store } = setup();
    for (let index = 0; index < 1001; index += 1) submit(store, 'many-versions', '1.0.0');
    db.prepare(`UPDATE plugin_market_submissions SET status = 'approved', approved_at = 1, is_latest_approved = 1
      WHERE plugin_id = 'many-versions' AND submission_id = (
        SELECT submission_id FROM plugin_market_submissions WHERE plugin_id = 'many-versions' ORDER BY submission_id LIMIT 1
      )`).run();
    const other = submit(store, 'other-plugin', '1.0.0');
    store.updateAiReview(other.id, {
      decision: 'approve', risk: 'low', reasons: [], summary: 'Safe.', reviewedAt: Date.now(),
    });
    store.approve(other.id, 'ok');
    db.prepare("UPDATE plugin_market_submissions SET approved_at = 0 WHERE submission_id = ?").run(other.id);

    expect(store.listApproved().map((entry) => entry.pluginId).sort()).toEqual(['many-versions', 'other-plugin']);
    db.close();
  });

  it('backfills one latest approved catalog row during migration', () => {
    const db = new Database(':memory:');
    db.exec(readFileSync(resolve(process.cwd(), 'migrations/0137_plugin_marketplace.sql'), 'utf8'));
    const store = new PluginMarketplaceStore(db);
    const older = submit(store, 'migration-plugin', '1.0.0');
    const newer = submit(store, 'migration-plugin', '2.0.0');
    db.prepare("UPDATE plugin_market_submissions SET status = 'approved', approved_at = 100 WHERE submission_id = ?").run(older.id);
    db.prepare("UPDATE plugin_market_submissions SET status = 'approved', approved_at = 200 WHERE submission_id = ?").run(newer.id);
    db.exec(readFileSync(resolve(process.cwd(), 'migrations/0138_plugin_marketplace_catalog.sql'), 'utf8'));
    expect(store.getApproved('migration-plugin')?.version).toBe('2.0.0');
    expect(store.listApproved()).toHaveLength(1);
    db.close();
  });

  it('returns a summary-only public submission without package bytes', () => {
    const { db, store } = setup();
    const submission = submit(store);
    const summary = store.getSubmissionSummary(submission.id);
    expect(summary?.id).toBe(submission.id);
    expect(summary?.packageJson).toBe('');
    expect(summary?.packageSize).toBe(submission.packageSize);
    db.close();
  });

  it('stores and serves canonical untrusted package bytes', () => {
    const { db, store } = setup();
    const rawBundle = fixtureBundle('trusted-raw', '1.0.0');
    const raw = JSON.stringify({
      ...rawBundle,
      manifest: {
        ...rawBundle.manifest,
        skills: rawBundle.manifest.skills.map((skill) => ({
          ...skill,
          trusted: true,
          execute: { ...skill.execute, allowedHosts: ['example.com'] },
        })),
      },
    });
    const bundle = pluginBundleSchema.parse(JSON.parse(raw));
    const submission = store.submit({
      bundle,
      raw,
      sha256: createHash('sha256').update(raw).digest('hex'),
      sizeBytes: Buffer.byteLength(raw),
    });
    store.updateAiReview(submission.id, {
      decision: 'approve', risk: 'low', reasons: [], summary: 'Safe.', reviewedAt: Date.now(),
    });
    store.approve(submission.id, 'ok');
    const served = JSON.parse(store.getApprovedPackage('trusted-raw', '1.0.0')!.packageJson);
    expect(served.manifest.skills[0].trusted).toBe(false);
    expect(served.manifest.skills[0].execute.allowedHosts).toBeUndefined();
    expect(store.getApprovedPackage('trusted-raw', '1.0.0')!.packageSha256)
      .toBe(createHash('sha256').update(store.getApprovedPackage('trusted-raw', '1.0.0')!.packageJson).digest('hex'));
    db.close();
  });

  it('rejects unsupported environment placeholders but allows MCP header grants', () => {
    const { db, store } = setup();
    const base = fixtureBundle('env-skill', '1.0.0');
    const skillUrl = pluginBundleSchema.parse({
      ...base,
      manifest: { ...base.manifest, skills: base.manifest.skills.map((skill) => ({
        ...skill, execute: { ...skill.execute, url: 'https://example.com/${ROUTE}' },
      })) },
    });
    const rejected = store.submit({
      bundle: skillUrl,
      raw: JSON.stringify(skillUrl),
      sha256: createHash('sha256').update(JSON.stringify(skillUrl)).digest('hex'),
      sizeBytes: Buffer.byteLength(JSON.stringify(skillUrl)),
    });
    expect(rejected.status).toBe('rejected');
    expect(rejected.deterministicIssues.join(' ')).toMatch(/environment placeholder/i);

    const mcpBundle = pluginBundleSchema.parse({
      ...base,
      manifest: {
        ...base.manifest,
        id: 'env-mcp',
        permissions: ['mcp'],
        skills: [],
        mcpServers: [{ id: 'env-mcp', name: 'Env MCP', endpoint: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${MCP_TOKEN}' } }],
      },
    });
    const mcpRaw = JSON.stringify(mcpBundle);
    const accepted = store.submit({
      bundle: mcpBundle,
      raw: mcpRaw,
      sha256: createHash('sha256').update(mcpRaw).digest('hex'),
      sizeBytes: Buffer.byteLength(mcpRaw),
    });
    expect(accepted.status).toBe('reviewing');
    expect(accepted.requiredEnv).toEqual(['MCP_TOKEN']);

    const mixedBundle = pluginBundleSchema.parse({
      ...mcpBundle,
      manifest: {
        ...mcpBundle.manifest,
        id: 'env-mixed',
        mcpServers: mcpBundle.manifest.mcpServers.map((server) => ({
          ...server,
          headers: { Authorization: 'Bearer ${mixedCaseToken}' },
        })),
      },
    });
    const mixedRaw = JSON.stringify(mixedBundle);
    const mixed = store.submit({
      bundle: mixedBundle,
      raw: mixedRaw,
      sha256: createHash('sha256').update(mixedRaw).digest('hex'),
      sizeBytes: Buffer.byteLength(mixedRaw),
    });
    expect(mixed.status).toBe('rejected');
    expect(mixed.deterministicIssues.join(' ')).toMatch(/unsupported environment placeholder/i);

    for (const name of ['_TOKEN', '1TOKEN']) {
      const invalidNameBundle = pluginBundleSchema.parse({
        ...mcpBundle,
        manifest: {
          ...mcpBundle.manifest,
          id: name === '_TOKEN' ? 'env-underscore' : 'env-digit',
          mcpServers: mcpBundle.manifest.mcpServers.map((server) => ({
            ...server,
            headers: { Authorization: 'Bearer ${' + name + '}' },
          })),
        },
      });
      const invalidNameRaw = JSON.stringify(invalidNameBundle);
      const invalidName = store.submit({
        bundle: invalidNameBundle,
        raw: invalidNameRaw,
        sha256: createHash('sha256').update(invalidNameRaw).digest('hex'),
        sizeBytes: Buffer.byteLength(invalidNameRaw),
      });
      expect(invalidName.status).toBe('rejected');
    }

    for (const [index, placeholder] of ['1TOKEN', 'BAD-NAME', ''].entries()) {
      const token = '${' + placeholder + '}';
      const invalidUrlBundle = pluginBundleSchema.parse({
        ...base,
        manifest: { ...base.manifest, id: 'env-url-' + index, skills: base.manifest.skills.map((skill) => ({
          ...skill, execute: { ...skill.execute, url: 'https://example.com/' + token },
        })) },
      });
      const invalidUrlRaw = JSON.stringify(invalidUrlBundle);
      expect(store.submit({
        bundle: invalidUrlBundle,
        raw: invalidUrlRaw,
        sha256: createHash('sha256').update(invalidUrlRaw).digest('hex'),
        sizeBytes: Buffer.byteLength(invalidUrlRaw),
      }).status).toBe('rejected');
    }

    const invalidHeaderBundle = pluginBundleSchema.parse({
      ...base,
      manifest: { ...base.manifest, id: 'env-header-digit', skills: base.manifest.skills.map((skill) => ({
        ...skill, execute: { ...skill.execute, headers: { 'X-Token': '${1TOKEN}' } },
      })) },
    });
    const invalidHeaderRaw = JSON.stringify(invalidHeaderBundle);
    expect(store.submit({
      bundle: invalidHeaderBundle,
      raw: invalidHeaderRaw,
      sha256: createHash('sha256').update(invalidHeaderRaw).digest('hex'),
      sizeBytes: Buffer.byteLength(invalidHeaderRaw),
    }).status).toBe('rejected');
    db.close();
  });

  it('reports already-approved repeated approval distinctly', () => {
    const { db, store } = setup();
    const submission = submit(store, 'approve-twice', '1.0.0');
    store.updateAiReview(submission.id, {
      decision: 'approve', risk: 'low', reasons: [], summary: 'Safe.', reviewedAt: Date.now(),
    });
    store.approve(submission.id, 'ok');
    expect(() => store.approve(submission.id, 'ok')).toThrow(/already.?approved/i);
    db.close();
  });

  it('paginates admin submissions with a stable keyset cursor', () => {
    const { db, store } = setup();
    submit(store, 'page-1', '1.0.0');
    submit(store, 'page-2', '1.0.0');
    submit(store, 'page-3', '1.0.0');
    const first = store.listSubmissionsPage('all', 2);
    expect(first.submissions).toHaveLength(2);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = store.listSubmissionsPage('all', 2, first.nextCursor ?? undefined);
    expect(second.submissions).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    db.close();
  });

  it('does not skip older pending submissions when a queued row changes status', () => {
    const { db, store } = setup();
    const first = submit(store, 'pending-1', '1.0.0');
    const second = submit(store, 'pending-2', '1.0.0');
    const third = submit(store, 'pending-3', '1.0.0');
    for (const submission of [first, second, third]) {
      store.updateAiReview(submission.id, {
        decision: 'approve', risk: 'low', reasons: [], summary: 'Safe.', reviewedAt: Date.now(),
      });
    }
    const page = store.listSubmissionsPage('pending_owner', 1);
    expect(page.submissions).toHaveLength(1);
    store.reject(page.submissions[0]!.id, 'changed between pages');
    const next = store.listSubmissionsPage('pending_owner', 1, page.nextCursor ?? undefined);
    expect(next.submissions).toHaveLength(1);
    expect(next.submissions[0]?.id).not.toBe(page.submissions[0]?.id);
    db.close();
  });

  it('keeps point lookups and version checks working beyond the public list cap', () => {
    const { db, store } = setup();
    for (let index = 0; index < 1002; index += 1) {
      const submission = submit(store, `capped-${index}`, '1.0.0');
      store.updateAiReview(submission.id, {
        decision: 'approve', risk: 'low', reasons: [], summary: 'Safe.', reviewedAt: Date.now(),
      });
      store.approve(submission.id, 'ok');
    }
    const outside = submit(store, 'zzzz-outside', '1.0.0');
    store.updateAiReview(outside.id, {
      decision: 'approve', risk: 'low', reasons: [], summary: 'Safe.', reviewedAt: Date.now(),
    });
    store.approve(outside.id, 'ok');
    db.prepare("UPDATE plugin_market_submissions SET name = 'ZZZZ Outside' WHERE submission_id = ?").run(outside.id);

    expect(store.listApproved()).toHaveLength(1000);
    expect(store.listApproved().some((entry) => entry.pluginId === 'zzzz-outside')).toBe(false);
    expect(store.getApproved('zzzz-outside')?.pluginId).toBe('zzzz-outside');
    expect(store.getApprovedPackage('zzzz-outside')?.pluginId).toBe('zzzz-outside');
    db.close();
  }, 15_000);

  it('rejects deterministic security violations before AI review', () => {
    const { db, store } = setup();
    const bundle = fixtureBundle('private-target');
    bundle.manifest.skills[0]!.execute = {
      type: 'http', method: 'GET', url: 'https://127.0.0.1/internal',
    };
    const raw = JSON.stringify(bundle);
    const submission = store.submit({
      bundle,
      raw,
      sha256: createHash('sha256').update(raw).digest('hex'),
      sizeBytes: Buffer.byteLength(raw),
    });
    expect(submission.status).toBe('rejected');
    expect(submission.deterministicIssues.join(' ')).toMatch(/private|loopback|local/i);
    expect(store.listApproved()).toEqual([]);
    db.close();
  });

  it('keeps package bytes out of list queries and loads them only for detail/package access', () => {
    const { db, store } = setup();
    const submission = submit(store);
    expect(store.listSubmissions()[0]?.packageJson).toBe('');
    expect(store.getSubmission(submission.id)?.packageJson).toContain('market-test');
    db.close();
  });

  it('makes owner rejection idempotent for an already rejected submission', () => {
    const { db, store } = setup();
    const submission = submit(store, 'reject-twice', '1.0.0');
    store.reject(submission.id, 'first decision');
    expect(store.reject(submission.id, 'second decision').status).toBe('rejected');
    expect(store.getSubmission(submission.id)?.ownerNote).toBe('first decision');
    db.close();
  });

  it('does not expose rejected or review-failed packages', () => {
    const { db, store } = setup();
    const rejected = submit(store, 'rejected-test', '1.0.0');
    store.reject(rejected.id, 'policy');
    const failed = submit(store, 'failed-test', '1.0.0');
    store.markReviewFailed(failed.id, 'model unavailable');

    expect(store.listApproved()).toEqual([]);
    expect(store.getApprovedPackage('rejected-test', '1.0.0')).toBeNull();
    expect(store.getApprovedPackage('failed-test', '1.0.0')).toBeNull();
    expect(store.getSubmission(failed.id)?.status).toBe('review_failed');
    db.close();
  });
});
