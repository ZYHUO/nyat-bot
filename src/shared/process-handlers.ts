// ────────────────────────────────────────
// Process-level handlers — testable policy for unhandled rejections and uncaught exceptions
//
// host-api 故意抛出的控制流错误——模型没 await 时会以 unhandledRejection /
// uncaughtException 的形式冒到进程级。它们不是 bug：发送预算用完 / 复读自己 /
// 传了非字符串 / 空文本。2026-09-21 实测这两个 handler 一天刷 130 条 error，
// 其中 86 条 `sendText_limit:6`、44 条 `echo_self_text`。
//
// 策略：
//   · 已知沙盒控制流 → info（看得见，不报警）
//   · 其他 unhandledRejection → error，进程继续
//   · 其他 uncaughtException → error 后退出，交由 supervisor 重启
// ────────────────────────────────────────
import type { Logger } from 'pino';

export const SANDBOX_CONTROL_FLOW_RE: readonly RegExp[] = [
  /^sendText_limit:/,
  /^sendText_non_string:/,
  /^banned_word:/,
  /^empty text$/,
  /^echo_self_text/,
];

/** 已知的沙盒控制流错误（故意抛出的拒绝，不是故障）。 */
export function isSandboxControlFlow(reason: unknown): boolean {
  const msg = reason instanceof Error ? reason.message : String(reason);
  return SANDBOX_CONTROL_FLOW_RE.some((re) => re.test(msg));
}

export interface ProcessHandlerDeps {
  logger: Pick<Logger, 'info' | 'error'>;
  /** 注入退出函数（测试用）；默认 `process.exit`。 */
  exit?: (code: number) => void;
}

export interface ProcessHandlers {
  unhandledRejection(reason: unknown): void;
  uncaughtException(err: unknown): void;
}

export function createProcessHandlers(deps: ProcessHandlerDeps): ProcessHandlers {
  const exit = deps.exit ?? ((code: number) => { process.exit(code); });
  let exiting = false;

  return {
    unhandledRejection(reason: unknown): void {
      if (isSandboxControlFlow(reason)) {
        deps.logger.info({ err: reason }, 'Unhandled rejection from sandbox control flow (expected)');
        return;
      }
      deps.logger.error({ err: reason }, 'Unhandled promise rejection (non-fatal)');
    },

    uncaughtException(err: unknown): void {
      if (isSandboxControlFlow(err)) {
        deps.logger.info({ err }, 'Uncaught exception from sandbox control flow (expected)');
        return;
      }
      if (exiting) {
        deps.logger.error({ err }, 'Uncaught exception during fatal exit');
        return;
      }
      exiting = true;
      deps.logger.error({ err }, 'Uncaught exception (fatal); exiting for supervisor restart');
      exit(1);
    },
  };
}
