/** Base application error */
export class AppError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(message: string, code = 'APP_ERROR', statusCode = 500) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface AIErrorDetails {
  tokenUsage?: {
    prompt: number;
    completion: number;
    total?: number;
    cached?: number;
    cacheWrite?: number;
    inputKnown?: boolean;
  };
  latencyMs?: number;
  providerRequests?: number;
  transportPath?: string;
}

/** AI provider errors (timeout, rate-limit, bad response) */
export class AIError extends AppError {
  public readonly provider: string;
  public readonly model: string;
  public readonly details?: AIErrorDetails;

  constructor(message: string, provider: string, model: string, code = 'AI_ERROR', details?: AIErrorDetails) {
    super(message, code, 502);
    this.name = 'AIError';
    this.provider = provider;
    this.model = model;
    this.details = details;
  }
}

/** AI routing/configuration errors (missing labels, invalid usage routes) */
export class AIConfigError extends AppError {
  constructor(message: string) {
    super(message, 'AI_CONFIG', 500);
    this.name = 'AIConfigError';
  }
}

/** Queue / BullMQ errors */
export class QueueError extends AppError {
  public readonly queue: string;

  constructor(message: string, queue: string) {
    super(message, 'QUEUE_ERROR', 503);
    this.name = 'QueueError';
    this.queue = queue;
  }
}
