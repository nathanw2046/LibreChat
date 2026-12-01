import { configSchema } from './config';

describe('OpenID application session binding configuration', () => {
  it('preserves native behavior when the opt-in is absent', () => {
    expect(configSchema.parse({ version: '1.3.0' }).openIdSessionBinding).toBeUndefined();
  });
  it('requires a nonempty application identity for an enabled binding', () => {
    expect(
      configSchema.safeParse({
        version: '1.3.0',
        openIdSessionBinding: { enabled: true, applicationId: ' ' },
      }).success,
    ).toBe(false);
    expect(
      configSchema.parse({
        version: '1.3.0',
        openIdSessionBinding: { enabled: true, applicationId: 'metactic-librechat-local' },
      }).openIdSessionBinding,
    ).toEqual({
      enabled: true,
      applicationId: 'metactic-librechat-local',
      waitTimeoutMs: 10000,
      pollIntervalMs: 100,
      maxRefreshHistory: 256,
    });
  });
});
