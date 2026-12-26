// ────────────────────────────────────────
// Minimal dependency-free Prometheus counter registry (借鉴 CGM:不引 prom-client,保持瘦依赖)
// ────────────────────────────────────────

const counters = new Map<string, number>(); // key = `name{labels}` → value

/**
 * 延迟直方图（进程内、有界）：
 *   - 每条 series 保留最近 MAX_HIST_SAMPLES 个样本（环形覆盖），count/sum 仍全量累计
 *   - series 总数上限 MAX_HIST_SERIES，防止高基数 label 把内存撑爆
 *   - 渲染为 Prometheus summary 形状：p50/p90/p95/p99 + _sum + _count
 * 这是给 /metrics 的人读口径（见 METRICS_BANNER）：只报告"已可测量"，不虚构收益。
 */
const histograms = new Map<string, HistogramSeries>();
const MAX_HIST_SAMPLES = 2048;
const MAX_HIST_SERIES = 2000;
const QUANTILES = [0.5, 0.9, 0.95, 0.99] as const;

interface HistogramSeries {
  name: string;
  labels: Record<string, string | number>;
  count: number;
  sum: number;
  samples: number[];
}

function sanitizeLabelValue(v: string | number): string {
  return String(v).replace(/[\\"\n]/g, '');
}

function labelPairs(labels: Record<string, string | number>): string {
  return Object.entries(labels)
    .map(([k, v]) => `${k}="${sanitizeLabelValue(v)}"`)
    .join(',');
}

function makeKey(name: string, labels: Record<string, string | number>): string {
  return `${name}{${labelPairs(labels)}}`;
}

/** Increment a labelled counter (creates it on first use). */
export function incrCounter(name: string, labels: Record<string, string | number>, by = 1): void {
  const k = makeKey(name, labels);
  counters.set(k, (counters.get(k) ?? 0) + by);
}

/** Observe one latency/quantity sample for a bounded labelled summary. */
export function observeHistogram(
  name: string,
  labels: Record<string, string | number>,
  value: number,
): void {
  if (!Number.isFinite(value)) return;
  const k = makeKey(name, labels);
  let series = histograms.get(k);
  if (!series) {
    if (histograms.size >= MAX_HIST_SERIES) return;
    series = { name, labels: { ...labels }, count: 0, sum: 0, samples: [] };
    histograms.set(k, series);
  }
  series.count += 1;
  series.sum += value;
  if (series.samples.length < MAX_HIST_SAMPLES) series.samples.push(value);
  else series.samples[series.count % MAX_HIST_SAMPLES] = value;
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[rank]!;
}

function renderHistogramSeries(series: HistogramSeries): string[] {
  const pairs = labelPairs(series.labels);
  const withQuantile = (q: number) => {
    const qPair = `quantile="${q}"`;
    return pairs ? `${pairs},${qPair}` : qPair;
  };
  const sorted = [...series.samples].sort((a, b) => a - b);
  const out = [`# TYPE ${series.name} summary`];
  for (const q of QUANTILES) {
    out.push(`${series.name}{${withQuantile(q)}} ${Number(quantile(sorted, q).toFixed(3))}`);
  }
  out.push(`${series.name}_sum${pairs ? `{${pairs}}` : ''} ${Number(series.sum.toFixed(3))}`);
  out.push(`${series.name}_count${pairs ? `{${pairs}}` : ''} ${series.count}`);
  return out;
}

/** Render all counters and histograms in Prometheus text exposition format. */
export function renderMetrics(): string {
  const byName = new Map<string, string[]>();
  for (const [k, v] of counters) {
    const n = k.slice(0, k.indexOf('{'));
    if (!byName.has(n)) byName.set(n, []);
    byName.get(n)!.push(`${k} ${v}`);
  }
  const out: string[] = [];
  for (const [n, samples] of byName) {
    out.push(`# TYPE ${n} counter`);
    out.push(...samples);
  }
  const histByName = new Map<string, HistogramSeries[]>();
  for (const series of histograms.values()) {
    const list = histByName.get(series.name);
    if (list) list.push(series);
    else histByName.set(series.name, [series]);
  }
  for (const seriesList of histByName.values()) {
    const first = seriesList[0]!;
    out.push(`# TYPE ${first.name} summary`);
    for (const series of seriesList) {
      const lines = renderHistogramSeries(series);
      out.push(...lines.slice(1)); // TYPE line emitted once per metric name
    }
  }
  return out.join('\n') + '\n';
}

/** Test-only: clear all in-process metrics. */
export function resetMetrics(): void {
  counters.clear();
  histograms.clear();
}

/**
 * round 73：**给 /metrics 加一个口径头**——raw Prometheus 是给机器读的，
 * 但这个仓库里它的主要读者其实是**人（我）每轮在看**。
 *
 * 问题（round 72 “输入不分级决策就会错”的应用）：逗号分隔的计数器列表
 * 没有任何"这个数为 0 是否可疑"的信息。round 64 给 session-report 加了机会成本，
 * 而兜看 /metrics 就看不到。
 *
 * 三句话写死在头里：
 *   1. 这些计数器托管在**进程内**，重启归零（原来就是这个语义，但要朗望一眼看到）
 *   2. 群睡期大量为 0 是**触发条件不成立**，不是功能坏了
 *   3. 想看越重启的越励，用 session-report.mts（它读日志，跟进程无关）
 *
 * 不随意加行：一行文本。这些信息本来就在 AGENTS.md “读生产效果”那节，
 * 但那里要主动想起去看；这里是读的时候就在眼前。
 */
const METRICS_BANNER = [
  '# NOTE 本轮进程内计数，重启归零（AGENTS.md: Reading the production effect of a change）',
  '# NOTE 群睡期大量为 0 = 触发条件不成立，不是功能坏了（round 44/64）',
  '# NOTE 要越重启的趋势看 npx tsx scripts/session-report.mts [days]（它读日志）',
].join('\n');

export function renderMetricsWithBanner(): string {
  return METRICS_BANNER + '\n' + renderMetrics();
}
