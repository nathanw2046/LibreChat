const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');
const { enterpriseAccess } = require('@librechat/api');
const {
  AccessRoleIds,
  PermissionBits,
  PrincipalType,
  ResourceType,
  SystemRoles,
} = require('librechat-data-provider');
const db = require('~/models');
const { grantPermission, findAccessibleResources } = require('~/server/services/PermissionService');
const router = require('./accessPermissions');

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (_req, _res, next) => next(),
  checkBan: (_req, _res, next) => next(),
  uaParser: (_req, _res, next) => next(),
  configMiddleware: (_req, _res, next) => next(),
}));
jest.mock('~/server/services/Config', () => ({}));

describe('Managed skill permission responses', () => {
  const managed = new mongoose.Types.ObjectId('6400000000000000000000ab');
  const personal = new mongoose.Types.ObjectId();
  const users = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
  const permitted = new Set();
  let server;
  let mongo;
  let url;

  function asUser(index) {
    const app = express();
    app.use((req, _res, next) => {
      req.user = { id: String(users[index]), role: SystemRoles.USER };
      enterpriseAccess.run(req.user, next, 'Bearer user-' + index);
    });
    app.get('/internal', async (req, res) => {
      res.json(
        await findAccessibleResources({
          userId: req.user.id,
          role: req.user.role,
          resourceType: ResourceType.SKILL,
          requiredPermissions: PermissionBits.VIEW,
        }),
      );
    });
    app.use('/api/permissions', router);
    return request(app);
  }

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
    await mongoose.connect(mongo.getUri());
    createModels(mongoose);
    await db.seedDefaultRoles();
    const authority = express();
    authority.get('/', (req, res) => {
      res.json({ resource_ids: permitted.has(req.headers.authorization) ? ['managed'] : [] });
    });
    await new Promise((resolve) => {
      server = authority.listen(0, '127.0.0.1', resolve);
    });
    url = 'http://127.0.0.1:' + server.address().port;
    for (const [index, principalId] of users.entries()) {
      await mongoose.models.User.create({
        _id: principalId,
        name: 'Reader',
        email: 'reader' + index + '@example.com',
        provider: 'local',
        role: SystemRoles.USER,
      });
      for (const resourceId of [managed, personal]) {
        await grantPermission({
          principalType: PrincipalType.USER,
          principalId,
          resourceType: ResourceType.SKILL,
          resourceId,
          accessRoleId: AccessRoleIds.SKILL_VIEWER,
          grantedBy: principalId,
        });
      }
    }
    await grantPermission({
      principalType: PrincipalType.USER,
      principalId: users[0],
      resourceType: ResourceType.AGENT,
      resourceId: managed,
      accessRoleId: AccessRoleIds.AGENT_VIEWER,
      grantedBy: users[0],
    });
  });
  beforeEach(() => {
    permitted.clear();
    permitted.add('Bearer user-0');
    enterpriseAccess.configure({ url, skills: { [managed]: 'managed' } });
  });
  afterEach(() => enterpriseAccess.configure(undefined));
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await mongo?.stop();
  });

  const prefix = '/api/permissions/' + ResourceType.SKILL + '/';
  it.each([0, 1])('hides individual managed permissions for user %i', async (index) => {
    const client = asUser(index);
    for (const id of [String(managed), String(managed).toUpperCase()]) {
      await client.get(prefix + id + '/effective').expect(404, {
        error: 'Not Found',
        message: 'Skill not found',
      });
    }
    const read = await client.get(prefix + personal + '/effective').expect(200);
    expect(read.body).toEqual({ permissionBits: PermissionBits.VIEW });
  });

  it('keeps authorization internal when access changes between two users', async () => {
    for (const allowed of [0, 1]) {
      permitted.clear();
      permitted.add('Bearer user-' + allowed);
      for (const index of [0, 1]) {
        const client = asUser(index);
        const internal = await client.get('/internal').expect(200);
        expect(internal.body.includes(String(managed))).toBe(index === allowed);
        expect(internal.body).toContain(String(personal));
        await client.get(prefix + 'effective/all').expect(200, { [personal]: PermissionBits.VIEW });
      }
    }
  });

  it.each([true, false])(
    'hides skills across a concurrent policy change (managed at start: %s)',
    async (initial) => {
      const configure = (enabled) =>
        enterpriseAccess.configure({ url, skills: enabled ? { [managed]: 'managed' } : {} });
      configure(initial);
      const lookup = db.getEffectivePermissions;
      const pending = jest
        .spyOn(db, 'getEffectivePermissions')
        .mockImplementationOnce(async (...args) => {
          const result = await lookup(...args);
          configure(!initial);
          return result;
        });
      try {
        await asUser(0)
          .get(prefix + managed + '/effective')
          .expect(404);
        expect(pending).toHaveBeenCalledTimes(1);
      } finally {
        pending.mockRestore();
      }
    },
  );

  it('preserves other resource types with the same identifier', async () => {
    const client = asUser(0);
    const agents = '/api/permissions/' + ResourceType.AGENT + '/';
    await client
      .get(agents + managed + '/effective')
      .expect(200, { permissionBits: PermissionBits.VIEW });
    const list = await client.get(agents + 'effective/all').expect(200);
    expect(list.body).toEqual({ [managed]: PermissionBits.VIEW });
  });
});
