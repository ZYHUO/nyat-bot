import { describe, expect, it } from 'vitest';

/**
 * Stage 4 的分段延迟直方图必须真的在 observeHistogram 的路径上。
 *
 * 和 new-counters-registered.test.ts 同一个道理：指标名拼错、调用点没接上、
 * 或者根本没调用，现象完全一样——/metrics 里恒无。这里同时验证两件事：
 *   1. registry 能把该名字渲染成 Prometheus summary（p50/p90/p95/p99 + sum + count）
 *   2. src/ 里存在真实的 observeHistogram('name', ...) 调用点
 */

const { observeHistogram, renderMetrics, resetMetrics } = await import('../../../src/metrics/registry.js');
const { execSync } = await import('node:child_process');

const NEW_HISTOGRAMS: Array<{ name: string; where: string }> = [
  { name: 'telegram_ingress_to_first_ack_ms', where: 'S08 ingress → 首片 ACK' },
  { name: 'attention_coalesce_wait_ms', where: 'S05 attention coalesce 等待' },
  { name: 'meta_tick_queue_ms', where: 'S01 Meta tick 排队等待' },
  { name: 'codeact_queue_ms', where: 'S03 CodeAct 任务排队' },
  { name: 'codeact_prompt_prepare_ms', where: 'S04 prompt 组装耗时' },
  { name: 'sandbox_slot_wait_ms', where: 'S02 沙箱槽位等待' },
  { name: 'sandbox_guest_busy_seconds', where: 'S02 沙箱执行占用' },
  { name: 'send_guard_ms', where: 'S07 发送前 guard 耗时' },
  { name: 'telegram_send_ms', where: 'S08 首片 ACK / 整条完成' },
  { name: 'telegram_429_backoff_ms', where: 'S08 429 退避等待' },
];

describe('Stage 4 分段延迟直方图都真的会导出', () => {
  for (const h of NEW_HISTOGRAMS) {
    it(`${h.name}（${h.where}）`, () => {
      resetMetrics();
      observeHistogram(h.name, { probe: 'stage4' }, 12.5);
      const out = renderMetrics();
      expect(out, `${h.name} 调了 observeHistogram 却没出现在 renderMetrics 里`).toContain(h.name);
      expect(out).toContain(`# TYPE ${h.name} summary`);
      expect(out).toContain(`probe="stage4",quantile="0.5"`);
      expect(out).toContain(`${h.name}_sum{probe="stage4"} 12.5`);
      expect(out).toContain(`${h.name}_count{probe="stage4"} 1`);
    });
  }

  it('每个直方图在 src/ 里都有一个真实的 observeHistogram 调用点', () => {
    const missing: string[] = [];
    for (const h of NEW_HISTOGRAMS) {
      const direct = execSync(
        `grep -rl "observeHistogram('${h.name}'" src/ --include=*.ts || true`,
        { encoding: 'utf8' },
      ).trim();
      if (!direct) missing.push(h.name);
    }
    expect(missing, '这些直方图在 src/ 里没有调用点（写了没接上）：\n' + missing.join('\n')).toEqual([]);
  });
});
