import { describe, it, expect } from 'vitest';
import { incrCounter, renderMetrics } from '../../../src/metrics/registry.js';

describe('metrics registry', () => {
  it('accumulates labelled counters and renders Prometheus text', () => {
    incrCounter('llm_requests_total', { usage: 'reply', label: 'deepseek' });
    incrCounter('llm_requests_total', { usage: 'reply', label: 'deepseek' });
    incrCounter('llm_tokens_total', { usage: 'reply', kind: 'prompt' }, 1500);
    const out = renderMetrics();
    expect(out).toContain('# TYPE llm_requests_total counter');
    expect(out).toContain('llm_requests_total{usage="reply",label="deepseek"} 2');
    expect(out).toContain('llm_tokens_total{usage="reply",kind="prompt"} 1500');
  });

  it('sanitizes label values (no quote/newline injection)', () => {
    incrCounter('test_metric', { label: 'a"b\nc' });
    const out = renderMetrics();
    expect(out).toContain('test_metric{label="abc"} 1');
  });
});

describe('metrics registry histograms', () => {
  it('renders p50/p90/p95/p99, count and sum with labels', async () => {
    const { observeHistogram, resetMetrics } = await import('../../../src/metrics/registry.js');
    resetMetrics();
    for (let i = 1; i <= 100; i++) observeHistogram('demo_latency_ms', { lane: 'group' }, i);
    const out = renderMetrics();
    expect(out).toContain('# TYPE demo_latency_ms summary');
    expect(out).toContain('demo_latency_ms{lane="group",quantile="0.5"} 50');
    expect(out).toContain('demo_latency_ms{lane="group",quantile="0.9"} 90');
    expect(out).toContain('demo_latency_ms{lane="group",quantile="0.95"} 95');
    expect(out).toContain('demo_latency_ms{lane="group",quantile="0.99"} 99');
    expect(out).toContain('demo_latency_ms_sum{lane="group"} 5050');
    expect(out).toContain('demo_latency_ms_count{lane="group"} 100');
  });

  it('keeps series separate per label set and ignores non-finite samples', async () => {
    const { observeHistogram, resetMetrics } = await import('../../../src/metrics/registry.js');
    resetMetrics();
    observeHistogram('split_latency_ms', { lane: 'dm' }, 10);
    observeHistogram('split_latency_ms', { lane: 'group' }, 100);
    observeHistogram('split_latency_ms', { lane: 'group' }, Number.NaN);
    observeHistogram('split_latency_ms', { lane: 'group' }, Number.POSITIVE_INFINITY);
    const out = renderMetrics();
    expect(out).toContain('split_latency_ms{lane="dm",quantile="0.5"} 10');
    expect(out).toContain('split_latency_ms_count{lane="dm"} 1');
    expect(out).toContain('split_latency_ms{lane="group",quantile="0.5"} 100');
    expect(out).toContain('split_latency_ms_count{lane="group"} 1');
  });

  it('bounds retained samples while keeping full count and sum', async () => {
    const { observeHistogram, resetMetrics } = await import('../../../src/metrics/registry.js');
    resetMetrics();
    for (let i = 0; i < 3000; i++) observeHistogram('bounded_latency_ms', { lane: 'dm' }, 5);
    const out = renderMetrics();
    expect(out).toContain('bounded_latency_ms_count{lane="dm"} 3000');
    expect(out).toContain('bounded_latency_ms_sum{lane="dm"} 15000');
    expect(out).toContain('bounded_latency_ms{lane="dm",quantile="0.5"} 5');
  });

  it('sanitizes histogram label values', async () => {
    const { observeHistogram, resetMetrics } = await import('../../../src/metrics/registry.js');
    resetMetrics();
    observeHistogram('sanitize_hist_ms', { label: 'a"b\nc' }, 7);
    const out = renderMetrics();
    expect(out).toContain('sanitize_hist_ms{label="abc",quantile="0.5"} 7');
  });
});
