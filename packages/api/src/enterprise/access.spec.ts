import type { IUser } from '@librechat/data-schemas';
import { OpenIDFamilyError } from '~/auth/openid/familyErrors';
import { mockCommercialAdmission } from './commercial.helper';
import { createEnterpriseAccess } from './access';

let commercialDecision: ReturnType<typeof mockCommercialAdmission>;
beforeEach(() => {
  commercialDecision = mockCommercialAdmission();
});

function user(id: string): Partial<IUser> {
  return { id, provider: 'openid', openidTokens: { access_token: id } } as Partial<IUser>;
}

describe('MT enterprise authorization', () => {
  const config = {
    url: 'https://mt.example/capabilities',
    mcpServers: { equipment: 'm1', quality: 'm2' },
    skills: { a: 's1', b: 's2' },
  };
  it('preserves default behavior when unconfigured', async () => {
    const access = createEnterpriseAccess();
    expect(await access.allows('mcp', 'equipment')).toBe(true);
  });
  it('rechecks the exact knowledge grant without reusing or altering discovery decisions', async () => {
    const server = 'https://mt.example/api/v1/integrations/librechat/knowledge/mcp';
    const publish = (extra = {}) =>
      access.loadConfig({
        enterpriseAccess: { ...config, mcpServers: { mt_knowledge: 'kb', ...extra } },
        mcpServers: { mt_knowledge: { url: server } },
      });
    const request = jest.fn(async () => Response.json({ resource_ids: ['kb'] }));
    const access = createEnterpriseAccess(request);
    publish();
    const local = jest.fn(async () => true);
    const check = () => access.authorizeChatKnowledge('alice', 'kb', server, local);
    expect(await check()).toBe(false);
    await new Promise<void>((resolve, reject) =>
      access.run(user('alice'), () => {
        (async () => {
          expect(await access.allows('mcp', 'mt_knowledge', 'alice')).toBe(true);
          expect(await access.authorizeChatKnowledge('bob', 'kb', server, local)).toBe(false);
          expect(await access.authorizeChatKnowledge('alice', 'other', server, local)).toBe(false);
          expect(await access.authorizeChatKnowledge('alice', 'kb', server + '/other', local)).toBe(
            false,
          );
          expect(request).toHaveBeenCalledTimes(1);
          request.mockResolvedValueOnce(Response.json({ resource_ids: [] }));
          expect(await check()).toBe(false);
          expect(local).not.toHaveBeenCalled();
          expect(await access.allows('mcp', 'mt_knowledge', 'alice')).toBe(true);
          expect(request).toHaveBeenCalledTimes(2);
          expect(await check()).toBe(true);
          request.mockImplementationOnce(async () => {
            publish();
            return Response.json({ resource_ids: ['kb'] });
          });
          expect(await check()).toBe(false);
          expect(local).toHaveBeenCalledTimes(1);
          local.mockImplementationOnce(async () => {
            publish();
            return true;
          });
          expect(await check()).toBe(false);
          publish({ other: 'kb' });
          expect(await check()).toBe(false);
        })().then(resolve, reject);
      }),
    );
  });
  it('isolates simultaneous people and memoizes only within one request', async () => {
    const request = jest.fn(
      async (_url: string, options: RequestInit) =>
        new Response(
          JSON.stringify({
            resource_ids:
              new Headers(options.headers).get('Authorization') === 'Bearer alice'
                ? ['m1', 's1']
                : ['m2', 's2'],
          }),
        ),
    );
    const access = createEnterpriseAccess(request);
    access.configure(config);
    const check = (id: string, server: string, skill: string) =>
      new Promise<void>((resolve, reject) =>
        access.run(user(id), () => {
          Promise.all([
            access.filterIds('mcp', ['equipment', 'quality'], id),
            access.filterIds('skill', ['a', 'b'], id),
          ])
            .then(([mcp, skills]) => {
              expect(mcp).toEqual([server]);
              expect(skills).toEqual([skill]);
              resolve();
            })
            .catch(reject);
        }),
      );
    await Promise.all([check('alice', 'equipment', 'a'), check('bob', 'quality', 'b')]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(await access.allows('mcp', 'equipment', 'alice')).toBe(false);
  });

  it('checks commercial permission before consulting a granted MCP resource', async () => {
    const denied = new Response('denied', { status: 403 });
    commercialDecision.mockResolvedValueOnce(denied);
    const request = jest.fn(async () => Response.json({ resource_ids: ['m1'] }));
    const access = createEnterpriseAccess(request);
    access.configure(config);

    const attempt = new Promise<void>((resolve, reject) =>
      access.run(user('alice'), () => {
        access.assertTool('query_mcp_equipment').then(resolve, reject);
      }),
    );
    await expect(attempt).rejects.toMatchObject({ status: 403 });
    expect(commercialDecision).toHaveBeenCalledTimes(1);
    expect(denied.bodyUsed).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });

  it('releases a rejected resource response and preserves its status', async () => {
    const denied = new Response('denied', { status: 401 });
    const access = createEnterpriseAccess(async () => denied);
    access.configure(config);
    const attempt = new Promise<boolean>((resolve, reject) =>
      access.run(user('alice'), () => {
        access.allows('skill', 'a').then(resolve, reject);
      }),
    );
    await expect(attempt).rejects.toMatchObject({ status: 401 });
    expect(denied.bodyUsed).toBe(true);
  });

  it('blocks direct calls and Skill-added tools without permission', async () => {
    const access = createEnterpriseAccess(jest.fn(async () => new Response('{"resource_ids":[]}')));
    access.configure(config);
    await new Promise<void>((resolve, reject) =>
      access.run(user('empty'), () => {
        access.assertTool('query_mcp_equipment').then(
          () => reject(new Error('unexpected authorization')),
          () => resolve(),
        );
      }),
    );
    await expect(access.assertTool('query_mcp_equipment')).rejects.toMatchObject({ status: 403 });
    expect(await access.allows('skill', 'personal')).toBe(true);
  });
  it('fails closed with sanitized errors on upstream failure', async () => {
    const access = createEnterpriseAccess(
      jest.fn(async () => {
        throw new Error('secret-token');
      }),
    );
    access.configure(config);
    await new Promise<void>((resolve, reject) =>
      access.run(user('alice'), () => {
        access.allows('skill', 'a').then(
          () => reject(new Error('unexpected authorization')),
          (error) => {
            expect(error.status).toBe(503);
            expect(error.message).not.toContain('secret');
            resolve();
          },
        );
      }),
    );
  });
});

it('supports authenticated bearer-only requests without a session token snapshot', async () => {
  const access = createEnterpriseAccess(async (_url, options) => {
    expect(new Headers(options.headers).get('Authorization')).toBe('Bearer signed-access');
    return new Response('{"resource_ids":["allowed"]}');
  });
  access.configure({ url: 'https://mt.example/capabilities', skills: { skill: 'allowed' } });
  await new Promise<void>((resolve, reject) =>
    access.run(
      { id: 'alice', provider: 'openid' },
      () => {
        access
          .allows('skill', 'skill', 'alice')
          .then((allowed) => {
            expect(allowed).toBe(true);
            resolve();
          })
          .catch(reject);
      },
      'Bearer signed-access',
    ),
  );
});

describe('request-bound enterprise credentials', () => {
  const settings = { url: 'https://mt.example/capabilities', skills: { a: 'allowed' } };
  function request(id: string) {
    return {
      user: { id, provider: 'openid', federatedTokens: { access_token: 'expired-snapshot' } },
      headers: { authorization: 'Bearer inbound-id-token' },
    } as unknown as Parameters<ReturnType<typeof createEnterpriseAccess>['runRequest']>[0];
  }
  it('refreshes before downstream authorization without modifying a cached user', async () => {
    const upstream = jest.fn(async (_url: string, options: RequestInit) => {
      expect(new Headers(options.headers).get('Authorization')).toBe('Bearer current-access');
      return new Response('{"resource_ids":["allowed"]}');
    });
    const access = createEnterpriseAccess(upstream);
    access.configure(settings);
    const req = request('alice');
    const cachedUser = req.user;
    await new Promise<void>((resolve, reject) => {
      void access.runRequest(
        req,
        (error?: unknown) => {
          if (error) return reject(error);
          access.allows('skill', 'a', 'alice').then((allowed) => {
            expect(allowed).toBe(true);
            resolve();
          }, reject);
        },
        async () => ({ access_token: 'current-access', expires_at: 9999999999 }),
      );
    });
    expect(cachedUser?.federatedTokens?.access_token).toBe('expired-snapshot');
    expect(req.user).not.toBe(cachedUser);
    expect(upstream).toHaveBeenCalledTimes(1);
  });
  it('never falls back to old credentials when the provider has no access token', async () => {
    const upstream = jest.fn();
    const access = createEnterpriseAccess(upstream);
    access.configure(settings);
    const next = jest.fn();
    await access.runRequest(request('alice'), next, async () => null);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 401 }));
    expect(upstream).not.toHaveBeenCalled();
  });
  it('preserves native credential failures for the owning error boundary', async () => {
    const access = createEnterpriseAccess(jest.fn());
    access.configure(settings);
    const failure = new Error('fixture credential failure');
    const next = jest.fn();
    await access.runRequest(request('alice'), next, async () => {
      throw failure;
    });
    expect(next).toHaveBeenCalledWith(failure);
  });
  it('does not acquire credentials when enterprise authorization is unconfigured', async () => {
    const access = createEnterpriseAccess();
    const provider = jest.fn(async () => null);
    const next = jest.fn();
    await access.runRequest(request('alice'), next, provider);
    expect(next).toHaveBeenCalledWith();
    expect(provider).not.toHaveBeenCalled();
  });
});

it('uses current family credentials for later tool checks and preserves retirement failures', async () => {
  let token = 'access-1';
  let retired = false;
  const seen: string[] = [];
  const access = createEnterpriseAccess(async (_url, options) => {
    seen.push(new Headers(options.headers).get('Authorization')!);
    return new Response('{"resource_ids":["sales-resource"]}');
  });
  access.configure({
    url: 'https://mt.example/capabilities',
    mcpServers: { sales: 'sales-resource' },
  });
  const req = {
    user: { id: 'alice', provider: 'openid', federatedTokens: { access_token: 'old-snapshot' } },
    headers: {},
  } as unknown as Parameters<typeof access.runRequest>[0];
  const failure = new OpenIDFamilyError('OPENID_FAMILY_REVOKED');
  await new Promise<void>((resolve, reject) => {
    void access.runRequest(
      req,
      (error?: unknown) => {
        if (error) return reject(error);
        void (async () => {
          await access.assertTool('query_mcp_sales');
          token = 'access-2';
          await access.assertTool('query_mcp_sales');
          retired = true;
          await expect(access.assertTool('query_mcp_sales')).rejects.toBe(failure);
          expect(seen).toEqual(['Bearer access-1', 'Bearer access-2']);
        })().then(resolve, reject);
      },
      async () => {
        if (retired) throw failure;
        return { access_token: token };
      },
    );
  });
});
