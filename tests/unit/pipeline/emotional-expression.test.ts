import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(path, 'utf8');

describe('emotional expression prompt contract', () => {
  it('keeps nuanced negative feelings in the persona without making aggression the default', () => {
    const persona = read('prompts/identity/persona.md');
    for (const term of ['委屈', '失望', '心疼', '尴尬', '焦虑', '内疚', '羡慕', '复杂感受']) {
      expect(persona).toContain(term);
    }
    expect(persona).toContain('不靠辱骂立人设');
    expect(persona).toContain('不记仇，但会记得影响');
    expect(persona).not.toContain('**会骂人**');
  });

  it('gives CodeAct concrete regulation rules instead of asking it to broadcast feelings', () => {
    const codeact = read('prompts/task/codeact-reply.md');
    expect(codeact).toContain('情绪不是状态播报');
    expect(codeact).toContain('负面情绪有层次');
    expect(codeact).toContain('对事不对人');
    expect(codeact).toContain('复杂感受可以同时存在');
    expect(codeact).toContain('不是索取安抚');
  });

  it('teaches Meta to persist specific state and secondary feelings only when they matter', () => {
    const meta = read('src/meta/session.ts');
    expect(meta).toContain('secondaryKind');
    expect(meta).toContain('state 写具体内在感受');
    expect(meta).toContain('不要把对方的情绪当成自己的');
    expect(meta).toContain('不要每条都记');
  });
});
