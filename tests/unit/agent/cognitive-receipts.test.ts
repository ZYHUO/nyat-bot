import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let db: Database.Database;

const envState = {
  COGNITIVE_EVENTS_ENABLED: true,
  COGNITIVE_OUTBOX_ENABLED: false,
  COGNITIVE_RECEIPTS_ENABLED: false,
  COGNITIVE_RECEIPTS_CHAT_IDS: [] as number[],
};

vi.mock('../../../src/db/sqlite.js', () => ({ getDb: () => db }));
vi.mock('../../../src/env.js', () => ({ env: () => envState }));
vi.mock('../../../src/shared/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  buildRootCorrelationKey,
  parseRootCorrelationKey,
  rootCorrelationKeySchema,
} from '../../../src/agent/cognitive-correlation.js';
import {
  claimActionDispatch,
  cognitiveReceiptsEnabledFor,
  findTerminalActionReceipt,
  hasTerminalActionReceipt,
  listActionReceipts,
  listDeliveryReceipts,
  listSilenceReceipts,
  recordActionReceipt,
  recordDeliveryReceipt,
  recordSilenceReceipt,
} from '../../../src/agent/cognitive-receipts.js';

const scope = { visibility: 'chat' as const, chatId: -100 };

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(readFileSync('migrations/0089_cognitive_events.sql', 'utf8'));
  envState.COGNITIVE_RECEIPTS_ENABLED = false;
  envState.COGNITIVE_RECEIPTS_CHAT_IDS = [];
});

afterEach(() => db.close());

describe('root correlation keys', () => {
  it('builds deterministic bounded keys with a fixed precedence', () => {
    expect(buildRootCorrelationKey({ anchorEventId: 'evt-1', chatId: -100, messageId: 5, taskId: 't1' }))
      .toBe('root:event:evt-1');
    expect(buildRootCorrelationKey({ chatId: -100, messageId: 5, taskId: 't1' }))
      .toBe('root:chat:-100:msg:5');
    expect(buildRootCorrelationKey({ chatId: -100, taskId: 't1' })).toBe('root:task:t1');
    expect(buildRootCorrelationKey({ chatId: -100 })).toBe('root:chat:-100');
    expect(buildRootCorrelationKey({})).toBeNull();
    expect(buildRootCorrelationKey({ chatId: 0 })).toBeNull();
  });

  it('parses only well-formed keys and rejects invalid segments', () => {
    expect(parseRootCorrelationKey('root:chat:-100:msg:5')).toEqual({
      kind: 'message', chatId: -100, messageId: 5, key: 'root:chat:-100:msg:5',
    });
    expect(parseRootCorrelationKey('root:task:t1')).toEqual({ kind: 'task', taskId: 't1', key: 'root:task:t1' });
    expect(parseRootCorrelationKey('root:chat:0')).toBeNull();
    expect(parseRootCorrelationKey('root:chat:-100:msg:0')).toBeNull();
    expect(parseRootCorrelationKey('root:event:')).toBeNull();
    expect(rootCorrelationKeySchema.safeParse('not-a-root').success).toBe(false);
  });
});

describe('unified cognitive receipts', () => {
  it('is default OFF: writes nothing until explicitly enabled', () => {
    expect(cognitiveReceiptsEnabledFor(-100)).toBe(false);
    expect(recordActionReceipt({ scope, actionId: 'a1', kind: 'reply', stage: 'proposed' })).toBeNull();
    expect(recordDeliveryReceipt({ chatId: -100, actionId: 'a1', status: 'delivered', plannedParts: 1, deliveredParts: 1, messageIds: [9] })).toBeNull();
    expect(recordSilenceReceipt({ chatId: -100, stage: 'send_guard', reason: 'echo_self_text' })).toBeNull();
    const rows = db.prepare('SELECT COUNT(*) AS n FROM cognitive_events').get() as { n: number };
    expect(rows.n).toBe(0);
  });

  it('records action, delivery and silence receipts under one root key', () => {
    envState.COGNITIVE_RECEIPTS_ENABLED = true;
    const rootKey = buildRootCorrelationKey({ chatId: -100, messageId: 5 })!;
    expect(recordActionReceipt({ rootKey, scope, actionId: 'a1', kind: 'meta_dispatch', stage: 'proposed' })?.inserted).toBe(true);
    expect(recordActionReceipt({ rootKey, scope, actionId: 'a1', kind: 'meta_dispatch', stage: 'dispatched' })?.inserted).toBe(true);
    expect(recordActionReceipt({ rootKey, scope, actionId: 'a1', kind: 'meta_dispatch', stage: 'acked', reason: 'done' })?.receipt.terminal).toBe(true);
    expect(recordDeliveryReceipt({
      rootKey, chatId: -100, actionId: 'a1', status: 'delivered',
      plannedParts: 2, deliveredParts: 2, messageIds: [11, 12], taskId: 't1',
    })?.inserted).toBe(true);
    expect(recordSilenceReceipt({
      rootKey, chatId: -100, stage: 'send_guard', reason: 'echo_self_text', messageId: 5,
    })?.inserted).toBe(true);

    expect(listActionReceipts(rootKey, 'a1').map((item) => item.receipt.stage)).toEqual([
      'proposed', 'dispatched', 'acked',
    ]);
    expect(findTerminalActionReceipt(rootKey, 'a1')?.receipt.stage).toBe('acked');
    expect(listDeliveryReceipts(rootKey, 'a1')[0]?.receipt.messageIds).toEqual([11, 12]);
    expect(listSilenceReceipts(rootKey)[0]?.receipt.reason).toBe('echo_self_text');
  });

  it('is idempotent and never overwrites a terminal receipt', () => {
    envState.COGNITIVE_RECEIPTS_ENABLED = true;
    const rootKey = buildRootCorrelationKey({ chatId: -100, messageId: 5 })!;
    recordActionReceipt({ rootKey, scope, actionId: 'a1', kind: 'reply', stage: 'proposed' });
    const again = recordActionReceipt({ rootKey, scope, actionId: 'a1', kind: 'reply', stage: 'proposed' });
    expect(again?.inserted).toBe(false);
    expect(listActionReceipts(rootKey, 'a1')).toHaveLength(1);

    recordActionReceipt({ rootKey, scope, actionId: 'a1', kind: 'reply', stage: 'acked', reason: 'delivered' });
    const late = recordActionReceipt({ rootKey, scope, actionId: 'a1', kind: 'reply', stage: 'failed', reason: 'late' });
    expect(late?.inserted).toBe(false);
    expect(late?.terminalAlready).toBe(true);
    expect(hasTerminalActionReceipt(rootKey, 'a1')).toBe(true);
    expect(findTerminalActionReceipt(rootKey, 'a1')?.receipt.stage).toBe('acked');
    expect(listActionReceipts(rootKey, 'a1')).toHaveLength(2);
  });

  it('refuses a duplicate dispatch after the first claim or terminal receipt', () => {
    envState.COGNITIVE_RECEIPTS_ENABLED = true;
    const rootKey = buildRootCorrelationKey({ chatId: -100, messageId: 5 })!;
    const first = claimActionDispatch({ rootKey, scope, actionId: 'a1', kind: 'meta_dispatch' });
    expect(first.allowed).toBe(true);
    const second = claimActionDispatch({ rootKey, scope, actionId: 'a1', kind: 'meta_dispatch' });
    expect(second.allowed).toBe(false);
    expect(second.reason).toBe('already_dispatched');
    recordActionReceipt({ rootKey, scope, actionId: 'a1', kind: 'meta_dispatch', stage: 'acked' });
    const third = claimActionDispatch({ rootKey, scope, actionId: 'a1', kind: 'meta_dispatch' });
    expect(third.allowed).toBe(false);
    expect(third.reason).toBe('terminal');
  });

  it('allows a claim after a non-terminal proposal, then refuses duplicates', () => {
    envState.COGNITIVE_RECEIPTS_ENABLED = true;
    const rootKey = buildRootCorrelationKey({ chatId: -100, messageId: 9 })!;
    recordActionReceipt({ rootKey, scope, actionId: 'a-proposed', kind: 'meta_dispatch', stage: 'proposed' });
    const first = claimActionDispatch({ rootKey, scope, actionId: 'a-proposed', kind: 'meta_dispatch' });
    expect(first.allowed).toBe(true);
    expect(first.failOpen).toBeUndefined();
    const duplicate = claimActionDispatch({ rootKey, scope, actionId: 'a-proposed', kind: 'meta_dispatch' });
    expect(duplicate.allowed).toBe(false);
    expect(duplicate.reason).toBe('already_dispatched');
  });

  it('fails open with an explicit flag when the receipt ledger cannot be written', () => {
    envState.COGNITIVE_RECEIPTS_ENABLED = true;
    envState.COGNITIVE_EVENTS_ENABLED = false;
    const rootKey = buildRootCorrelationKey({ chatId: -100, messageId: 10 })!;
    const claim = claimActionDispatch({ rootKey, scope, actionId: 'a-fail-open', kind: 'meta_dispatch' });
    expect(claim).toEqual({ allowed: true, failOpen: true });
    expect(listActionReceipts(rootKey, 'a-fail-open')).toHaveLength(0);
    envState.COGNITIVE_EVENTS_ENABLED = true;
  });

  it('rejects a root key that belongs to another chat and persists no message text', () => {
    envState.COGNITIVE_RECEIPTS_ENABLED = true;
    const otherChatKey = buildRootCorrelationKey({ chatId: -200, messageId: 5 })!;
    expect(recordActionReceipt({ rootKey: otherChatKey, scope, actionId: 'a1', kind: 'reply', stage: 'acked' })).toBeNull();
    const eventRoot = buildRootCorrelationKey({ anchorEventId: 'evt-1' })!;
    expect(recordActionReceipt({ rootKey: eventRoot, scope, actionId: 'a2', kind: 'reply', stage: 'blocked', reason: 'guard' })?.receipt.reason).toBe('guard');
    const row = db.prepare('SELECT fact_json FROM cognitive_events').get() as { fact_json: string };
    expect(row.fact_json).not.toContain('text');
    expect(row.fact_json).not.toContain('reasoning');
  });

  it('respects the per-chat graylist', () => {
    envState.COGNITIVE_RECEIPTS_ENABLED = true;
    envState.COGNITIVE_RECEIPTS_CHAT_IDS = [-100];
    expect(cognitiveReceiptsEnabledFor(-100)).toBe(true);
    expect(cognitiveReceiptsEnabledFor(-200)).toBe(false);
    expect(recordActionReceipt({ scope: { visibility: 'chat', chatId: -200 }, actionId: 'a1', kind: 'reply', stage: 'acked' })).toBeNull();
  });
});
