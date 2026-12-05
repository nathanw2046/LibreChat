import type { IUser } from '@librechat/data-schemas';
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
    commercialDecision.mockResolvedValueOnce(new Response(null, { status: 403 }));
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
    expect(request).not.toHaveBeenCalled();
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
