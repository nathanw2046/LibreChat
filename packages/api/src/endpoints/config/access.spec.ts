import axios from 'axios';
import type { Response } from 'express';
import type { ServerRequest } from '~/types';
import { OpenIDReauthRequiredError } from '~/utils/oidc';
import { createModelAccessController } from './access';

jest.mock('axios');
jest.mock('~/utils', () => ({ resolveHeaders: ({ headers }: { headers: unknown }) => headers }));
const get = jest.mocked(axios.get);

describe('permission-scoped model metadata bridge', () => {
  function setup(
    resourcesURL = 'https://mt.example/api/v1/me/model-access',
    authorization = 'Bearer user-token',
  ) {
    const endpoint = {
      name: 'MT',
      baseURL: 'https://mt.example/v1',
      apiKey: 'server-key',
      resourcesURL,
      models: { default: [], fetch: true, strict: true },
      headers: { Authorization: authorization },
    };
    const req = {
      query: { endpoint: 'MT' },
      config: { endpoints: { custom: [endpoint] } },
      user: { id: 'alice' },
    } as unknown as ServerRequest;
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    return { req, res, handler: createModelAccessController({ getAppConfig: jest.fn() }) };
  }
  beforeEach(() => get.mockReset());
  it('returns only display metadata, never upstream credentials', async () => {
    get.mockResolvedValue({
      data: {
        models: [
          { model_id: 'fast', display_name: 'Fast', base_url: 'private', credential_env: 'secret' },
        ],
        quota: { status: 'not_configured' },
      },
    });
    const { req, res, handler } = setup();
    await handler(req, res as unknown as Response);
    const body = res.json.mock.calls[0][0];
    expect(body.models).toEqual([{ model_id: 'fast', display_name: 'Fast' }]);
    expect(JSON.stringify(body)).not.toMatch(/private|secret/);
    expect(get).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ maxRedirects: 0, headers: { Authorization: 'Bearer user-token' } }),
    );
  });
  it('preserves local credential failures without an upstream request', async () => {
    const { req, res } = setup();
    delete req.config;
    const handler = createModelAccessController({
      getAppConfig: jest.fn().mockRejectedValue(new OpenIDReauthRequiredError('private-token')),
    });
    await handler(req, res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: expect.objectContaining({
        code: 'AUTH_ACCESS_TOKEN_REQUIRED',
        origin: 'openid',
      }),
    });
    expect(get).not.toHaveBeenCalled();
  });
  it('does not forward a user token to a different origin', async () => {
    const { req, res, handler } = setup('https://other.example/models');
    await handler(req, res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(get).not.toHaveBeenCalled();
  });
  it('rejects a missing user token without using the endpoint service key', async () => {
    const { req, res, handler } = setup(undefined, 'Bearer ');
    await handler(req, res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(get).not.toHaveBeenCalled();
  });
});
