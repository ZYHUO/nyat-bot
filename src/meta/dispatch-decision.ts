import type { AttentionItem } from './types.js';

export type MetaDispatchDecision = {
  source: 'direct' | 'heart' | 'meta_llm' | 'wait_resume' | 'defer_replay';
  autoDispatch: boolean;
};

export function hasHeartDispatchDecision(item: Pick<AttentionItem, 'dispatchDecision'>): boolean {
  return item.dispatchDecision?.source === 'heart' && item.dispatchDecision.autoDispatch;
}
