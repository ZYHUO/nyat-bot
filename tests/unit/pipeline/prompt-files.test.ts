import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildCodeActSystemPrompt } from '../../../src/subagent/capability-prompt.js';

function readPrompt(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), 'prompts', relativePath), 'utf-8');
}

describe('reply prompt files', () => {
  it('reply prompt tells final writer to rely on provided tool results rather than self-calling tools', () => {
    const prompt = readPrompt('task/reply.md');

    expect(prompt).toContain('[TOOL_RESULTS]');
    expect(prompt).not.toContain('工具搜索');
    expect(prompt).not.toContain('直接调用');
  });

  it('reply prompt encourages two short messages when more natural than one long message', () => {
    const prompt = readPrompt('task/reply.md');

    expect(prompt).toContain('优先输出 2 条');
    expect(prompt).toContain('一般最多 2 条');
  });

  it('reply prompt: 多个不同的人问不同的事 → 必须分人各回一条(不揉成一句)', () => {
    const prompt = readPrompt('task/reply.md');
    // C:强指令,防被改软回"想圆回去就"
    expect(prompt).toContain('必须分人各回一条');
    expect(prompt).toContain('绝对不要把要回给好几个人的话揉进一条');
  });

  it('judge prompt has no tier references (REPLY_PRO/REPLY_MAX removed)', () => {
    const prompt = readPrompt('task/judge.md');

    expect(prompt).not.toContain('REPLY_MAX');
    expect(prompt).not.toContain('REPLY_PRO');
    expect(prompt).not.toContain('replyTier');
  });

  it('H0: no servant language anywhere (主人≠主子，亲近但不跪)', () => {
    const files = [
      'identity/persona.md',
      'identity/behavior-style.md',
      'style/tone.md',
      'safety/guardrails.md',
      'task/judge.md',
      'task/reply.md',
      'task/planner.md',
      'task/codeact-reply.md',
    ];
    const banned = ['软下来', '软一点、听话', '还是帮你办', '不反驳不解释', '绝不犟', '立刻停'];
    for (const f of files) {
      const prompt = readPrompt(f);
      for (const b of banned) {
        expect(prompt, `${f} contains servant phrase: ${b}`).not.toContain(b);
      }
    }
  });

  it('H0: equal-footing markers present (别跪/棱角/拒绝权)', () => {
    expect(readPrompt('identity/persona.md')).toContain('主人≠主子');
    expect(readPrompt('identity/persona.md')).toContain('我的棱角');
    expect(readPrompt('task/reply.md')).toContain('直接指令要掂量');
    expect(readPrompt('task/judge.md')).toContain('不跪');
  });

  it('H0+H3: servant @ ban lifted, heard-but-pass licensed with guardrails', () => {
    // H3: 主动@解禁 —— 旧禁令必须消失,新写法必须在(防回潮)
    expect(readPrompt('safety/guardrails.md')).not.toContain('不主动 @ 任何人');
    expect(readPrompt('safety/guardrails.md')).toContain('不许编 username');
    // H0: 听见了但不想理 —— judge + heart 双入口都有,且三铁律齐全
    for (const f of ['task/judge.md', 'task/heart.md']) {
      const prompt = readPrompt(f);
      expect(prompt, `${f} missing heard-but-pass`).toContain('听见了但不想理');
      expect(prompt, `${f} missing heard_but_pass marker`).toContain('heard_but_pass');
    }
    expect(readPrompt('task/judge.md')).not.toContain('第 3 次必须 REPLY');
    expect(readPrompt('task/heart.md')).not.toContain('第 3 次必须接');
  });
});

describe('prompt conflict convergence (real prompt files)', () => {
  const persona = readPrompt('identity/persona.md');
  const guardrails = readPrompt('safety/guardrails.md');
  const tone = readPrompt('style/tone.md');
  const codeact = readPrompt('task/codeact-reply.md');

  it('removes hardcoded account identifiers; host binding owns identity', () => {
    for (const [name, text] of [['persona', persona], ['guardrails', guardrails], ['tone', tone]] as const) {
      for (const literal of ['@example_nyat_bot', '1000000001', '1000000004', '@example_owner', '@example_maintainer']) {
        expect(text, `${name} still hardcodes ${literal}`).not.toContain(literal);
      }
    }
    expect(persona).toContain('宿主注入的主人身份块');
    expect(persona).toContain('主人≠主子');
    expect(guardrails).toContain('主人是谁由宿主注入的主人身份块决定');
  });

  it('unifies the tool-result marker as [observation] and keeps legacy compatibility', () => {
    expect(guardrails).toContain('`[observation]`');
    expect(guardrails).toContain('旧回复路径写作 `[TOOL_RESULTS]`');
    expect(codeact).toContain('工具结果');
  });

  it('does not ban code/steps/lists in the safety layer; formatting follows the task layer', () => {
    expect(guardrails).not.toContain('禁止 HTML、标题语法、编号清单、排比小作文');
    expect(guardrails).toContain('格式跟任务层走');
    expect(tone).toContain('需要代码、步骤或比较时正常展开');
    expect(codeact).toContain('回复长短由语境决定');
  });

  it('treats cross-platform accounts as unbound unless the host explicitly links them', () => {
    expect(guardrails).toContain('不同平台的账号默认不当作同一个人');
    expect(guardrails).toContain('只有宿主显式绑定后才合并身份');
    expect(persona).toContain('默认不把不同平台的账号认作同一个人');
  });

  it('real merged CodeAct prompt keeps safety and style layers intact after capability filtering', () => {
    const merged = buildCodeActSystemPrompt(
      [persona, guardrails, tone, codeact].join('\n\n---\n\n'),
      ['telegram.sendText', 'runtime.endTask'],
      -100123,
    );
    expect(merged).toContain('[observation]');
    expect(merged).toContain('格式跟任务层走');
    expect(merged).not.toContain('@example_nyat_bot');
    expect(merged).not.toContain('禁止 HTML、标题语法');
    expect(merged).toContain('telegram.sendText');
  });
});
