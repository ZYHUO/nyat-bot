// ────────────────────────────────────────
// Log-safe text metadata
// ────────────────────────────────────────
// Default logs carry length + short sha256 only. Raw message bodies are a
// privacy hazard (and redacted by pino); the opt-in preview flag is the only
// path that emits a truncated snippet, under dedicated `diagPreview` keys that
// redaction leaves visible.

import { createHash } from 'node:crypto';
import { env } from '../env.js';

export interface TextFingerprint {
  textLen: number;
  textHash: string;
}

export function textFingerprint(text: string | null | undefined): TextFingerprint {
  const value = text ?? '';
  return {
    textLen: value.length,
    textHash: createHash('sha256').update(value).digest('hex').slice(0, 12),
  };
}

export interface LogTextMeta extends TextFingerprint {
  diagPreview?: string;
}

/** Primary text field for a log record. Default: length + hash only. */
export function logTextMeta(text: string | null | undefined, previewLen = 60): LogTextMeta {
  const value = text ?? '';
  return {
    ...textFingerprint(value),
    ...(env().SEND_LOG_PREVIEW_ENABLED ? { diagPreview: value.slice(0, previewLen) } : {}),
  };
}

export interface LogPriorMeta {
  priorLen: number;
  priorHash: string;
  diagPriorPreview?: string;
}

/** Comparison/prior text field (echo / near-dup), kept distinct from the primary. */
export function logPriorMeta(text: string | null | undefined, previewLen = 60): LogPriorMeta {
  const value = text ?? '';
  return {
    priorLen: value.length,
    priorHash: textFingerprint(value).textHash,
    ...(env().SEND_LOG_PREVIEW_ENABLED ? { diagPriorPreview: value.slice(0, previewLen) } : {}),
  };
}
