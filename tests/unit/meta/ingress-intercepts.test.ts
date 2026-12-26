import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('../../../src/env.js', () => ({
  env: () => ({
    MASTER_UID: 1,
    BOT_USERNAME: 'example_nyat_bot',
    META_SUBAGENT_ENABLED: true,
    META_SUBAGENT_CHAT_IDS: [] as number[],
  }),
}));

vi.mock('../../../src/tracking/user-profile.js', () => ({
  getMuteState: vi.fn(),
}));

import { getMuteState } from '../../../src/tracking/user-profile.js';
import { metaMuteBlocksReply } from '../../../src/meta/ingress-intercepts.js';
import type { FormattedMessage } from '../../../src/shared/types.js';

const baseMsg = (over: Partial<FormattedMessage> = {}): FormattedMessage => ({
  role: 'user',
  uid: 42,
  username: 'u',
  fullName: 'U',
  timestamp: 1,
  messageId: 1,
  textContent: 'hi',
  isForwarded: false,
  ...over,
});

describe('meta ingress classify', () => {
  beforeEach(() => {
    vi.mocked(getMuteState).mockReset();
  });

  it('blocks hard-mute and soft-mute non-direct', () => {
    vi.mocked(getMuteState).mockReturnValue({ level: 2, temporary: false });
    expect(metaMuteBlocksReply(-100, baseMsg(), true)).toBe(true);

    vi.mocked(getMuteState).mockReturnValue({ level: 1, temporary: false });
    expect(metaMuteBlocksReply(-100, baseMsg(), false)).toBe(true);
    expect(metaMuteBlocksReply(-100, baseMsg(), true)).toBe(false);
  });
});
