// ────────────────────────────────────────
// BullMQ Worker — message 处理流水线
// ────────────────────────────────────────

import { Worker, UnrecoverableError, DelayedError } from "bullmq";
import type { Job } from "bullmq";
import { QUEUE_NAME } from "./jobs.js";
import type { MessageJobData } from "./jobs.js";
import { getRedis } from "../db/redis.js";
import { handleWaitResume } from "../pipeline/timing/chat-runtime.js";
import { logger } from "../shared/logger.js";
import { env } from "../env.js";

let _worker: Worker<MessageJobData> | undefined;

const KNOWN_JOB_TYPES = new Set<MessageJobData['type']>([
  'message', 'allowlist_review', 'wait_resume', 'chat_turn', 'defer_resume',
]);

async function processMessage(job: Job<MessageJobData>, token?: string): Promise<void> {
  if (!job.data || !KNOWN_JOB_TYPES.has(job.data.type)) {
    throw new UnrecoverableError(
      `Unknown job type: ${String((job.data as MessageJobData | undefined)?.type)}`,
    );
  }

  if (job.data.type !== 'wait_resume') {
    logger.info({ jobId: job.id, jobType: job.data.type }, 'Discarding job from retired chat pipeline');
    return;
  }

  const result = await handleWaitResume({
    chatId: job.data.chatId,
    waitResume: job.data.waitResume,
    jobId: job.id,
  });
  if (result?.status === 'early') {
    await job.moveToDelayed(result.waitUntil, token);
    throw new DelayedError();
  }
}

export function startWorker(): Worker<MessageJobData> {
  if (_worker) return _worker;

  const concurrency = env().QUEUE_CONCURRENCY;

  _worker = new Worker<MessageJobData>(QUEUE_NAME, processMessage, {
    connection: getRedis(),
    concurrency,
    // AI 调用可能很慢:lock 太短会被 stalled checker 判死重新投递 → 同一 job
    // 重复执行(duplicate reply)。5min 是"正常回合不会碰到、真卡死又不会等太久"
    // 的折中;更长的生成应改用 job.extendLock。
    lockDuration: 300_000,     // 5 min
    stalledInterval: 120_000,  // check stalls every 2 min
  });

  _worker.on("failed", (job, err) => {
    // 记完整 err 对象(stack+context),只记 message 时生产排障等于盲排。
    logger.error({ jobId: job?.id, jobType: job?.data?.type, err }, "Job failed");
  });

  _worker.on("error", (err) => {
    logger.error({ err }, "Worker error");
  });

  logger.info({ concurrency }, "BullMQ worker started");
  return _worker;
}

export async function closeWorker(): Promise<void> {
  if (_worker) {
    await _worker.close();
    _worker = undefined;
  }
}
