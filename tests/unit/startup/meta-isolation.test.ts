import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ epoch: 1, profile: vi.fn(), preflight: vi.fn() }));
vi.mock('../../../src/env.js', () => ({ env: () => ({ META_ACTIVATED_AT_SEC: state.epoch }) }));
vi.mock('../../../src/sandbox/codeact/runner.js', () => ({ configuredCodeActProfile: state.profile, preflightCodeActIsolation: state.preflight }));
import { assertMetaIsolationReady } from '../../../src/startup/meta-isolation.js';
beforeEach(() => { state.epoch = 1; state.profile.mockReset(); state.preflight.mockReset(); });
describe('Meta startup isolation gate', () => {
  it('refuses to take over chat without a fixed activation boundary', async () => {
    state.epoch = 0;
    await expect(assertMetaIsolationReady()).rejects.toThrow('meta_activation_epoch_required');
    expect(state.preflight).not.toHaveBeenCalled();
  });
  it('always requires the configured isolation profile', async () => {
    state.profile.mockImplementation(() => { throw new Error('unavailable'); });
    await expect(assertMetaIsolationReady()).rejects.toThrow('unavailable');
    expect(state.profile).toHaveBeenCalledOnce();
  });
  it('rejects an enabled Meta with isolation disabled', async () => {
    state.profile.mockImplementation(() => { throw new Error('codeact_isolation_disabled'); });
    await expect(assertMetaIsolationReady()).rejects.toThrow('codeact_isolation_disabled');
    expect(state.preflight).not.toHaveBeenCalled();
  });
  it('requires the actual configured profile to execute successfully', async () => {
    const profile = { bwrapPath: '/fixed/bwrap' };
    state.profile.mockReturnValue(profile);
    state.preflight.mockResolvedValue({ available: false, reason: 'namespace_denied' });
    await expect(assertMetaIsolationReady()).rejects.toThrow('meta_isolation_preflight_failed: namespace_denied');
    expect(state.preflight).toHaveBeenCalledExactlyOnceWith(profile);
    state.preflight.mockResolvedValue({ available: true });
    await expect(assertMetaIsolationReady()).resolves.toBeUndefined();
  });
});
