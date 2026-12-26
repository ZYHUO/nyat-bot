import { describe, it, expect, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AIError } from "../../../src/shared/errors.js";

let db: Database.Database;
const callWithFallbackMock = vi.fn();

vi.mock("../../../src/db/sqlite.js", () => ({
  getDb: () => db,
}));

vi.mock("../../../src/ai/fallback.js", () => ({
  callWithFallback: (...args: unknown[]) => callWithFallbackMock(...args),
}));

vi.mock("../../../src/env.js", () => ({
  env: () => ({
    GROUP_NORMS_INFER_USAGE: "judge",
    GROUP_NORMS_AUTO_UPDATE_ENABLED: false,
    GROUP_NORMS_TTL_HOURS: 6,
  }),
}));

vi.mock("../../../src/shared/config.js", () => ({
  loadCachedPrompt: () => "group norms system prompt",
}));

const {
  parseNormsOutput,
  saveGroupNorms,
  getGroupNorms,
  needsRefresh,
  shouldScheduleGroupNormsRefresh,
  inferGroupNorms,
  buildNormsBlock,
  __resetGroupNormsRefreshStateForTest,
} = await import("../../../src/agent/group-norms.js");

beforeEach(() => {
  db = new Database(":memory:");
  db.exec(
    readFileSync(
      join(__dirname, "../../../migrations/0063_group_norms.sql"),
      "utf8",
    ),
  );
  db.exec(
    readFileSync(
      join(__dirname, "../../../migrations/0104_group_norm_revisions.sql"),
      "utf8",
    ),
  );
  db.exec(
    readFileSync(
      join(__dirname, "../../../migrations/0109_hypothesis_update_audit.sql"),
      "utf8",
    ),
  );
  callWithFallbackMock.mockReset();
  __resetGroupNormsRefreshStateForTest();
});

describe("parseNormsOutput", () => {
  it("parses JSON array, caps at 5, strips short", () => {
    const r = parseNormsOutput(
      '```json\n["玩梗多", "短句", "x", "不聊政治", "技术为主", "深夜活跃", "超长的一条规则超过八十个字会被截断处理"]\n```',
    );
    expect(r.length).toBeLessThanOrEqual(5);
    expect(r).not.toContain("x");
  });

  it("returns empty on garbage", () => {
    expect(parseNormsOutput("")).toEqual([]);
    expect(parseNormsOutput("我不知道")).toEqual([]);
  });
});

describe("saveGroupNorms / getGroupNorms", () => {
  it("roundtrips and rejects DM chatId", () => {
    saveGroupNorms(-100123, ["玩梗多", "短句"], 30);
    const n = getGroupNorms(-100123)!;
    expect(n.norms).toEqual(["玩梗多", "短句"]);
    expect(n.sampleCount).toBe(30);
    // DM 不建
    saveGroupNorms(1000000001, ["私聊风格"], 5);
    expect(getGroupNorms(1000000001)).toBeNull();
  });

  it("needsRefresh true when missing or stale", () => {
    expect(needsRefresh(-100123, 3600)).toBe(true);
    saveGroupNorms(-100123, ["短句"], 10);
    expect(needsRefresh(-100123, 3600)).toBe(false);
  });

  it("replays the latest norm revision at an as-of timestamp", () => {
    const now = Math.floor(Date.now() / 1000);
    saveGroupNorms(-100123, ["最初规范"], 5);
    const first = db
      .prepare(
        "SELECT last_updated_at FROM group_norm_revisions WHERE chat_id = ? ORDER BY revision DESC LIMIT 1",
      )
      .get(-100123) as { last_updated_at: number };
    db.prepare(
      "UPDATE group_norms SET norms = ?, sample_count = ?, last_updated_at = ? WHERE chat_id = ?",
    ).run(
      JSON.stringify(["后来规范"]),
      20,
      Math.max(now, first.last_updated_at + 10),
      -100123,
    );

    expect(getGroupNorms(-100123)!.norms).toEqual(["后来规范"]);
    expect(getGroupNorms(-100123, first.last_updated_at + 5)!.norms).toEqual([
      "最初规范",
    ]);
  });
});

describe("inferGroupNorms", () => {
  it("skips DM and too-few messages", async () => {
    expect(
      await inferGroupNorms({ chatId: 1000000001, recentMessages: ["a", "b"] }),
    ).toBeNull();
    expect(
      await inferGroupNorms({ chatId: -100, recentMessages: ["a", "b", "c"] }),
    ).toBeNull();
  });

  it("infers norms but does not activate model self-certification", async () => {
    callWithFallbackMock.mockResolvedValue({
      content: '["玩梗多", "短句为主"]',
    });
    const r = await inferGroupNorms({
      chatId: -100123,
      recentMessages: [
        "哈哈笑死",
        "绷不住了",
        "这也行",
        "草",
        "哈哈哈哈",
        "绝了",
      ],
    });
    expect(r).toEqual(["玩梗多", "短句为主"]);
    expect(getGroupNorms(-100123)).toBeNull();
  });

  it("unparseable output → null, no save", async () => {
    callWithFallbackMock.mockResolvedValue({ content: "无法判断" });
    const r = await inferGroupNorms({
      chatId: -100123,
      recentMessages: ["a", "b", "c", "d", "e"],
    });
    expect(r).toBeNull();
    expect(getGroupNorms(-100123)).toBeNull();
  });

  it("suppresses reschedule after attempt even when auto-update is closed", async () => {
    callWithFallbackMock.mockResolvedValue({ content: '["玩梗多", "短句为主"]' });
    expect(shouldScheduleGroupNormsRefresh(-100123, 3600)).toBe(true);
    const r = await inferGroupNorms({
      chatId: -100123,
      recentMessages: ["a1", "b2", "c3", "d4", "e5"],
    });
    expect(r).toEqual(["玩梗多", "短句为主"]);
    expect(shouldScheduleGroupNormsRefresh(-100123, 3600)).toBe(false);
    // Persisted candidate row suppresses refresh across memory reset too.
    __resetGroupNormsRefreshStateForTest();
    expect(shouldScheduleGroupNormsRefresh(-100123, 3600)).toBe(false);
  });

  it("deduplicates concurrent inferGroupNorms calls for the same chat", async () => {
    let resolveCall!: (v: { content: string }) => void;
    callWithFallbackMock.mockReturnValue(
      new Promise((res) => {
        resolveCall = res;
      }),
    );
    const p1 = inferGroupNorms({
      chatId: -100456,
      recentMessages: ["a1", "b2", "c3", "d4", "e5"],
    });
    const p2 = inferGroupNorms({
      chatId: -100456,
      recentMessages: ["a1", "b2", "c3", "d4", "e5"],
    });
    expect(shouldScheduleGroupNormsRefresh(-100456, 3600)).toBe(false);
    resolveCall({ content: '["技术讨论"]' });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(callWithFallbackMock).toHaveBeenCalledTimes(1);
    expect(r1).toEqual(["技术讨论"]);
    expect(r2).toBeNull();
  });

  it("backs off on AI_CONCURRENCY_BUSY without immediate reschedule", async () => {
    callWithFallbackMock.mockRejectedValue(
      new AIError("AI account concurrency queue timed out", "concurrency", "unknown", "AI_CONCURRENCY_BUSY"),
    );
    const r = await inferGroupNorms({
      chatId: -100789,
      recentMessages: ["a1", "b2", "c3", "d4", "e5"],
    });
    expect(r).toBeNull();
    expect(shouldScheduleGroupNormsRefresh(-100789, 3600)).toBe(false);
  });
});

describe("buildNormsBlock", () => {
  it("returns empty when no norms", () => {
    expect(buildNormsBlock(-100123)).toBe("");
  });

  it("builds [群氛围] block", () => {
    saveGroupNorms(-100123, ["玩梗多"], 10);
    const b = buildNormsBlock(-100123);
    expect(b).toContain("[群氛围]");
    expect(b).toContain("玩梗多");
  });
});
