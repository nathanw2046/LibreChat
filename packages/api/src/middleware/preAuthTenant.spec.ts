import { getTenantId, getUserId, getRequestId, logger } from '@librechat/data-schemas';
import type { Request, Response, NextFunction } from 'express';
import { preAuthTenantMiddleware, withJwtAuthTenant } from './preAuthTenant';
import { _resetTenantMiddlewareStrictCache } from './tenant';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  },
}));

describe('preAuthTenantMiddleware', () => {
  const originalTrustTenantHeader = process.env.TRUST_TENANT_HEADER;
  let req: {
    headers: Record<string, string | string[] | undefined>;
    ip?: string;
    path?: string;
    tenantId?: string;
    user?: { id: string; tenantId: string };
  };
  let res: Partial<Response>;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.TRUST_TENANT_HEADER;
    req = { headers: {} };
    res = {};
  });

  afterAll(() => {
    if (originalTrustTenantHeader === undefined) {
      delete process.env.TRUST_TENANT_HEADER;
      return;
    }
    process.env.TRUST_TENANT_HEADER = originalTrustTenantHeader;
  });

  it('calls next() without ALS context when no X-Tenant-Id header is present', () => {
    let capturedTenantId: string | undefined = 'sentinel';
    const capturedNext: NextFunction = () => {
      capturedTenantId = getTenantId();
    };

    preAuthTenantMiddleware(req as Request, res as Response, capturedNext);
    expect(capturedTenantId).toBeUndefined();
  });

  it('calls next() without ALS context when X-Tenant-Id header is empty', () => {
    req.headers = { 'x-tenant-id': '' };
    let capturedTenantId: string | undefined = 'sentinel';
    const capturedNext: NextFunction = () => {
      capturedTenantId = getTenantId();
    };

    preAuthTenantMiddleware(req as Request, res as Response, capturedNext);
    expect(capturedTenantId).toBeUndefined();
  });

  it('ignores X-Tenant-Id unless the deployment explicitly trusts the header', () => {
    req.headers = { 'x-tenant-id': 'attacker-selected' };
    let capturedTenantId: string | undefined = 'sentinel';
    const capturedNext: NextFunction = () => {
      capturedTenantId = getTenantId();
    };

    preAuthTenantMiddleware(req as Request, res as Response, capturedNext);
    expect(capturedTenantId).toBeUndefined();
  });

  it('wraps downstream in ALS context when the deployment trusts X-Tenant-Id', () => {
    process.env.TRUST_TENANT_HEADER = 'TRUE';
    req.headers = { 'x-tenant-id': 'acme-corp' };
    let capturedTenantId: string | undefined;
    const capturedNext: NextFunction = () => {
      capturedTenantId = getTenantId();
    };

    preAuthTenantMiddleware(req as Request, res as Response, capturedNext);
    expect(capturedTenantId).toBe('acme-corp');
  });

  it('propagates request ID from pre-auth routes', () => {
    req.headers = { 'x-request-id': 'req-preauth' };
    let capturedRequestId: string | undefined;
    const capturedNext: NextFunction = () => {
      capturedRequestId = getRequestId();
    };

    preAuthTenantMiddleware(req as Request, res as Response, capturedNext);
    expect(capturedRequestId).toBe('req-preauth');
  });

  it('does not inherit request identity before authentication', () => {
    req.tenantId = 'untrusted-tenant';
    req.user = { id: 'untrusted-user', tenantId: 'untrusted-tenant' };
    let capturedContext: { tenantId?: string; userId?: string } = {};
    const capturedNext: NextFunction = () => {
      capturedContext = { tenantId: getTenantId(), userId: getUserId() };
    };

    preAuthTenantMiddleware(req as Request, res as Response, capturedNext);

    expect(capturedContext).toEqual({ tenantId: undefined, userId: undefined });
  });

  it('ignores __SYSTEM__ sentinel and logs warning', () => {
    process.env.TRUST_TENANT_HEADER = 'true';
    req.headers = { 'x-tenant-id': '__SYSTEM__' };
    req.ip = '10.0.0.1';
    req.path = '/api/config';
    let capturedTenantId: string | undefined = 'should-be-overwritten';
    const capturedNext: NextFunction = () => {
      capturedTenantId = getTenantId();
    };

    preAuthTenantMiddleware(req as Request, res as Response, capturedNext);
    expect(capturedTenantId).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('__SYSTEM__'),
      expect.objectContaining({ ip: '10.0.0.1', path: '/api/config' }),
    );
  });

  it('ignores array-valued headers (Express can produce these)', () => {
    process.env.TRUST_TENANT_HEADER = 'true';
    req.headers = { 'x-tenant-id': ['a', 'b'] as unknown as string };
    let capturedTenantId: string | undefined = 'sentinel';
    const capturedNext: NextFunction = () => {
      capturedTenantId = getTenantId();
    };

    preAuthTenantMiddleware(req as Request, res as Response, capturedNext);
    expect(capturedTenantId).toBeUndefined();
  });

  it('ignores tenant IDs containing invalid characters and logs warning', () => {
    process.env.TRUST_TENANT_HEADER = 'true';
    req.headers = { 'x-tenant-id': 'tenant:injected' };
    req.ip = '192.168.1.1';
    req.path = '/api/auth/login';
    let capturedTenantId: string | undefined = 'sentinel';
    const capturedNext: NextFunction = () => {
      capturedTenantId = getTenantId();
    };

    preAuthTenantMiddleware(req as Request, res as Response, capturedNext);
    expect(capturedTenantId).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('malformed'),
      expect.objectContaining({ ip: '192.168.1.1', path: '/api/auth/login' }),
    );
  });

  it('trims whitespace from tenant ID header', () => {
    process.env.TRUST_TENANT_HEADER = 'true';
    req.headers = { 'x-tenant-id': '  acme-corp  ' };
    let capturedTenantId: string | undefined;
    const capturedNext: NextFunction = () => {
      capturedTenantId = getTenantId();
    };

    preAuthTenantMiddleware(req as Request, res as Response, capturedNext);
    expect(capturedTenantId).toBe('acme-corp');
  });

  it('ignores tenant IDs exceeding max length and logs warning', () => {
    process.env.TRUST_TENANT_HEADER = 'true';
    req.headers = { 'x-tenant-id': 'a'.repeat(200) };
    req.ip = '192.168.1.1';
    req.path = '/api/share/abc';
    let capturedTenantId: string | undefined = 'sentinel';
    const capturedNext: NextFunction = () => {
      capturedTenantId = getTenantId();
    };

    preAuthTenantMiddleware(req as Request, res as Response, capturedNext);
    expect(capturedTenantId).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('malformed'),
      expect.objectContaining({ ip: '192.168.1.1', length: 200, path: '/api/share/abc' }),
    );
  });
});

describe('withJwtAuthTenant', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      TENANT_ISOLATION_STRICT: 'true',
      TRUST_TENANT_HEADER: 'true',
    });
    _resetTenantMiddlewareStrictCache();
  });
  afterEach(_resetTenantMiddlewareStrictCache);

  it('pins the lookup tenant until Passport returns, even outside its original context', () => {
    const req = { headers: { 'x-tenant-id': 'team-a' } } as unknown as Request & {
      tenantId?: string;
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const lookup = jest.fn();
    const accept = jest.fn();
    withJwtAuthTenant(req, res as unknown as Response, jest.fn(), 'openidJwt', (verify) =>
      lookup(getTenantId(), verify),
    );
    expect(lookup).toHaveBeenCalledWith('team-a', expect.any(Function));
    expect(getTenantId()).toBeUndefined();
    const [, verify] = lookup.mock.calls[0];
    req.tenantId = 'team-b';
    verify({ tenantId: 'team-a' }, accept);
    expect(accept).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ message: 'Unauthorized', code: 'TENANT_MISMATCH' });
  });

  it.each([
    ['jwt', 'true'],
    ['openidJwt', 'false'],
  ])('leaves %s (strict=%s) to the authenticated tenant middleware', (strategy, strict) => {
    process.env.TENANT_ISOLATION_STRICT = strict;
    const req = { headers: { 'x-tenant-id': 'team-b' } } as unknown as Request;
    const accepted = jest.fn();
    withJwtAuthTenant(req, {} as Response, jest.fn(), strategy, (verify) =>
      verify({ tenantId: 'team-a' }, () => accepted(getTenantId())),
    );
    expect(accepted).toHaveBeenCalledWith(undefined);
  });
});

describe('reserved tenant header boundary', () => {
  it('rejects the tenantless persistence sentinel before invoking unauthenticated handlers', () => {
    const previous = process.env.TRUST_TENANT_HEADER;
    process.env.TRUST_TENANT_HEADER = 'true';
    const response = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    try {
      preAuthTenantMiddleware(
        { headers: { 'x-tenant-id': '_' } } as unknown as Request,
        response as unknown as Response,
        next,
      );
      expect(response.status).toHaveBeenCalledWith(400);
      expect(response.json).toHaveBeenCalledWith({ error: 'Reserved tenant identifier' });
      expect(next).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.TRUST_TENANT_HEADER;
      else process.env.TRUST_TENANT_HEADER = previous;
    }
  });
});
