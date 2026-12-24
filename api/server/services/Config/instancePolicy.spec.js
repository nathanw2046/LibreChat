jest.mock('~/cache/getLogStores');

const mockGetAppConfig = jest.fn();
jest.mock('~/server/services/Config/app', () => ({
  getAppConfig: (...args) => mockGetAppConfig(...args),
}));

jest.mock('~/server/services/Config/ldap', () => ({
  getLdapConfig: jest.fn(() => null),
}));

const mockHasCapability = jest.fn(() => Promise.resolve(false));
const mockGetHeldCapabilities = jest.fn(() => Promise.resolve(new Set()));
jest.mock('~/server/middleware/roles/capabilities', () => ({
  hasCapability: (...args) => mockHasCapability(...args),
  getHeldCapabilities: (...args) => mockGetHeldCapabilities(...args),
}));

const mockGetBanner = jest.fn();
jest.mock('~/models', () => ({
  getBanner: (...args) => mockGetBanner(...args),
}));

jest.mock('~/server/middleware/optionalJwtAuth', () => (_req, _res, next) => next());

const mockGetTenantId = jest.fn(() => undefined);
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  getTenantId: (...args) => mockGetTenantId(...args),
}));

const mockResolveBuildInfo = jest.fn(() => ({
  commit: null,
  commitShort: null,
  branch: null,
  buildDate: null,
}));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  getCloudFrontConfig: jest.fn(() => null),
  resolveBuildInfo: (...args) => mockResolveBuildInfo(...args),
}));

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const { readInstancePolicy } = require('./instancePolicy');
const { refreshActiveYamlDigest } = require('~/server/services/MetacticPublisher');
const configRoute = require('~/server/routes/config');
const bannerRoute = require('~/server/routes/banner');

function createTestApp(user = null) {
  const app = express();
  app.disable('x-powered-by');
  if (user) {
    app.use((req, _res, next) => {
      req.user = user;
      next();
    });
  }
  app.use('/api/config', configRoute);
  app.use('/api/banner', bannerRoute);
  return app;
}

describe('instancePolicy service and LC routes integration', () => {
  let tmpDir;
  const savedEnv = {};
  const trackedEnvKeys = [
    'MT_LC_UI_POLICY_DIR',
    'MT_PUBLISHER_SOCKET',
    'CONFIG_PATH',
    'APP_TITLE',
    'CUSTOM_FOOTER',
    'HELP_AND_FAQ_URL',
    'SHOW_BIRTHDAY_ICON',
    'SANDPACK_BUNDLER_URL',
    'SANDPACK_STATIC_BUNDLER_URL',
    'CONVERSATION_IMPORT_MAX_FILE_SIZE_BYTES',
  ];

  beforeEach(async () => {
    for (const key of trackedEnvKeys) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mt-lc-policy-test-'));
    await refreshActiveYamlDigest(path.join(tmpDir, 'missing-librechat.yaml'));
    mockGetAppConfig.mockResolvedValue({
      registration: { socialLogins: ['openid'] },
      interfaceConfig: { fileCitations: true },
      fileConfig: { endpoints: {} },
    });
    mockGetBanner.mockResolvedValue(null);
  });

  afterEach(async () => {
    await refreshActiveYamlDigest(path.join(tmpDir, 'missing-librechat.yaml'));
    for (const key of trackedEnvKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
    jest.clearAllMocks();
  });

  describe('readInstancePolicy()', () => {
    it('returns null when MT_LC_UI_POLICY_DIR is unset, file is missing, or JSON is malformed', async () => {
      expect(await readInstancePolicy()).toBeNull();

      process.env.MT_LC_UI_POLICY_DIR = tmpDir;
      expect(await readInstancePolicy()).toBeNull();

      await fs.writeFile(path.join(tmpDir, 'instance-policy.json'), '{not-json', 'utf8');
      expect(await readInstancePolicy()).toBeNull();

      await fs.writeFile(path.join(tmpDir, 'instance-policy.json'), '["array"]', 'utf8');
      expect(await readInstancePolicy()).toBeNull();
    });

    it('rejects present but invalid revision or configRevision markers', async () => {
      process.env.MT_LC_UI_POLICY_DIR = tmpDir;

      for (const bad of ['', '   ', 123, 'r'.repeat(129), 'rev\u0000bad']) {
        await fs.writeFile(
          path.join(tmpDir, 'instance-policy.json'),
          JSON.stringify({ revision: bad, appTitle: 'Valid Title' }),
          'utf8',
        );
        expect(await readInstancePolicy()).toBeNull();

        await fs.writeFile(
          path.join(tmpDir, 'instance-policy.json'),
          JSON.stringify({ revision: 'rev-1', configRevision: bad, appTitle: 'Valid Title' }),
          'utf8',
        );
        expect(await readInstancePolicy()).toBeNull();
      }
    });

    it('parses a valid full instance-policy.json payload including empty customFooter', async () => {
      process.env.MT_LC_UI_POLICY_DIR = tmpDir;
      const fullPayload = {
        revision: 'rev-1-a1b2c3d4',
        configRevision: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        appTitle: 'Metactic AI',
        customFooter: '',
        helpAndFaqURL: 'https://console.metactic.ai/portal',
        sharedLinksEnabled: true,
        publicSharedLinksEnabled: false,
        hideBirthdayIcon: true,
        sandpackBundlerURL: 'https://sandpack.corp.internal:8443',
        sandpackStaticBundlerURL: '',
        conversationImportMaxFileSizeBytes: 26214400,
        banner: {
          enabled: true,
          bannerId: 'mt-banner-9f8e7d6c',
          message: '今晚 22:00 进行例行维护',
          dismissible: true,
        },
      };
      await fs.writeFile(
        path.join(tmpDir, 'instance-policy.json'),
        JSON.stringify(fullPayload),
        'utf8',
      );

      expect(await readInstancePolicy()).toEqual(fullPayload);
    });

    it('accepts safe http/https/mailto/relative helpAndFaqURL values and rejects dangerous schemes', async () => {
      process.env.MT_LC_UI_POLICY_DIR = tmpDir;

      for (const safeUrl of [
        'https://console.metactic.ai/help',
        'http://intranet.local:8080/faq',
        'mailto:it-helpdesk@example.com',
        '/portal/help',
        '',
      ]) {
        await fs.writeFile(
          path.join(tmpDir, 'instance-policy.json'),
          JSON.stringify({ revision: 'rev-1', helpAndFaqURL: safeUrl }),
          'utf8',
        );
        const policy = await readInstancePolicy();
        expect(policy.helpAndFaqURL).toBe(safeUrl);
      }

      for (const unsafeUrl of [
        'javascript:alert(1)',
        '  \u00a0JavaScript:alert(document.domain)',
        'java\tscript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'vbscript:msgbox(1)',
        '//evil.example.com/phish',
        `https://example.com/${'a'.repeat(500)}`,
      ]) {
        await fs.writeFile(
          path.join(tmpDir, 'instance-policy.json'),
          JSON.stringify({
            revision: 'rev-1',
            appTitle: 'Still Valid',
            helpAndFaqURL: unsafeUrl,
          }),
          'utf8',
        );
        const policy = await readInstancePolicy();
        expect(policy).not.toBeNull();
        expect(policy.appTitle).toBe('Still Valid');
        expect(policy).not.toHaveProperty('helpAndFaqURL');
      }
    });

    it('sanitizes each optional field individually so invalid fields fall back without breaking valid fields', async () => {
      process.env.MT_LC_UI_POLICY_DIR = tmpDir;
      await fs.writeFile(
        path.join(tmpDir, 'instance-policy.json'),
        JSON.stringify({
          revision: null,
          configRevision: null,
          appTitle: 'x'.repeat(121),
          customFooter: '企业内部 AI 工作台',
          helpAndFaqURL: 'javascript:void(0)',
          sharedLinksEnabled: 'yes',
          publicSharedLinksEnabled: false,
          hideBirthdayIcon: true,
          sandpackBundlerURL: 'ftp://invalid.scheme.local',
          sandpackStaticBundlerURL: 'https://static-sandpack.corp.local',
          conversationImportMaxFileSizeBytes: 500 * 1024 * 1024 + 1,
          banner: {
            enabled: true,
            bannerId: '',
            message: 'bad banner id',
            dismissible: true,
          },
        }),
        'utf8',
      );

      const policy = await readInstancePolicy();
      expect(policy).toEqual({
        revision: null,
        configRevision: null,
        customFooter: '企业内部 AI 工作台',
        publicSharedLinksEnabled: false,
        hideBirthdayIcon: true,
        sandpackStaticBundlerURL: 'https://static-sandpack.corp.local',
      });
    });
  });

  describe('GET /api/banner', () => {
    it('gives precedence to a database banner when present', async () => {
      process.env.MT_LC_UI_POLICY_DIR = tmpDir;
      await fs.writeFile(
        path.join(tmpDir, 'instance-policy.json'),
        JSON.stringify({
          revision: 'rev-1',
          banner: {
            enabled: true,
            bannerId: 'mt-banner-1',
            message: 'Policy banner',
            dismissible: true,
          },
        }),
        'utf8',
      );
      const dbBanner = {
        bannerId: 'db-banner-99',
        message: 'Database banner wins',
        displayFrom: '2026-01-01T00:00:00.000Z',
        displayTo: null,
        isPublic: true,
        persistable: true,
      };
      mockGetBanner.mockResolvedValueOnce(dbBanner);

      const res = await request(createTestApp()).get('/api/banner');
      expect(res.status).toBe(200);
      expect(res.body).toEqual(dbBanner);
    });

    it('serves instance-policy banner with persistable = !dismissible when DB banner is null', async () => {
      process.env.MT_LC_UI_POLICY_DIR = tmpDir;
      await fs.writeFile(
        path.join(tmpDir, 'instance-policy.json'),
        JSON.stringify({
          revision: 'rev-2',
          banner: {
            enabled: true,
            bannerId: 'mt-banner-dismissible',
            message: '可关闭维护通知',
            dismissible: true,
          },
        }),
        'utf8',
      );

      let res = await request(createTestApp()).get('/api/banner');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        bannerId: 'mt-banner-dismissible',
        message: '可关闭维护通知',
        displayFrom: '1970-01-01T00:00:00.000Z',
        displayTo: null,
        isPublic: true,
        persistable: false,
      });

      await fs.writeFile(
        path.join(tmpDir, 'instance-policy.json'),
        JSON.stringify({
          revision: 'rev-3',
          banner: {
            enabled: true,
            bannerId: 'mt-banner-pinned',
            message: '常驻合规公告',
            dismissible: false,
          },
        }),
        'utf8',
      );

      res = await request(createTestApp()).get('/api/banner');
      expect(res.status).toBe(200);
      expect(res.body.persistable).toBe(true);
    });

    it('returns null body when policy banner is disabled or empty', async () => {
      process.env.MT_LC_UI_POLICY_DIR = tmpDir;
      await fs.writeFile(
        path.join(tmpDir, 'instance-policy.json'),
        JSON.stringify({
          revision: 'rev-4',
          banner: {
            enabled: false,
            bannerId: 'mt-banner-off',
            message: 'Disabled banner',
            dismissible: true,
          },
        }),
        'utf8',
      );

      const res = await request(createTestApp()).get('/api/banner');
      expect(res.status).toBe(200);
      expect(res.text).toBe('');
    });
  });

  describe('GET /api/config with instancePolicy and activeYamlDigest', () => {
    const mockUser = { id: 'user-001', role: 'USER' };

    it('exposes mtLcPolicy and overridden appTitle on unauthenticated probe without leaking post-login fields', async () => {
      const yamlPath = path.join(tmpDir, 'librechat.yaml');
      const yamlContent = 'version: 1.3.19\ncache: true\n';
      await fs.writeFile(yamlPath, yamlContent, 'utf8');
      const expectedDigest = crypto.createHash('sha256').update(yamlContent).digest('hex');
      await refreshActiveYamlDigest(yamlPath);

      process.env.MT_LC_UI_POLICY_DIR = tmpDir;
      process.env.APP_TITLE = 'Fallback Env Title';
      process.env.CUSTOM_FOOTER = 'Env Footer';
      await fs.writeFile(
        path.join(tmpDir, 'instance-policy.json'),
        JSON.stringify({
          revision: 'rev-7-deadbeef',
          configRevision: expectedDigest,
          appTitle: 'Metactic AI 企业工作台',
          customFooter: 'Policy Footer',
          helpAndFaqURL: 'https://console.metactic.ai/portal',
        }),
        'utf8',
      );

      const res = await request(createTestApp(null)).get('/api/config');
      expect(res.status).toBe(200);
      expect(res.body.appTitle).toBe('Metactic AI 企业工作台');
      expect(res.body.mtLcPolicy).toEqual({
        revision: 'rev-7-deadbeef',
        configRevision: expectedDigest,
        activeYamlDigest: expectedDigest,
      });
      expect(res.body).not.toHaveProperty('customFooter');
      expect(res.body).not.toHaveProperty('helpAndFaqURL');
    });

    it('exposes uninitialized mtLcPolicy with activeYamlDigest when MT_LC_UI_POLICY_DIR is set but policy file is absent', async () => {
      const yamlPath = path.join(tmpDir, 'librechat.yaml');
      await fs.writeFile(yamlPath, 'version: 1.3.19\n', 'utf8');
      const digest = await refreshActiveYamlDigest(yamlPath);

      process.env.MT_LC_UI_POLICY_DIR = tmpDir;
      const res = await request(createTestApp(null)).get('/api/config');
      expect(res.status).toBe(200);
      expect(res.body.mtLcPolicy).toEqual({
        revision: null,
        configRevision: null,
        activeYamlDigest: digest,
      });
    });

    it('applies all post-login policy overrides for authenticated requests', async () => {
      process.env.MT_LC_UI_POLICY_DIR = tmpDir;
      process.env.CUSTOM_FOOTER = 'Env Footer To Override With Empty String';
      process.env.HELP_AND_FAQ_URL = 'https://old.example/faq';
      process.env.SHOW_BIRTHDAY_ICON = 'true';
      process.env.SANDPACK_BUNDLER_URL = 'https://old-bundler.example';
      process.env.SANDPACK_STATIC_BUNDLER_URL = 'https://old-static.example';
      process.env.CONVERSATION_IMPORT_MAX_FILE_SIZE_BYTES = '1024';

      await fs.writeFile(
        path.join(tmpDir, 'instance-policy.json'),
        JSON.stringify({
          revision: 'rev-8',
          configRevision: 'cfg-rev-8',
          appTitle: 'Metactic AI',
          customFooter: '',
          helpAndFaqURL: '/portal/faq',
          sharedLinksEnabled: false,
          publicSharedLinksEnabled: true,
          hideBirthdayIcon: true,
          sandpackBundlerURL: 'https://sandpack.internal:8443',
          sandpackStaticBundlerURL: 'https://sandpack-static.internal:8443',
          conversationImportMaxFileSizeBytes: 52428800,
        }),
        'utf8',
      );

      mockGetAppConfig.mockResolvedValue({
        registration: { socialLogins: ['openid'] },
        interfaceConfig: { fileCitations: true },
        fileConfig: { autoSnapshotOnShare: true },
      });

      const res = await request(createTestApp(mockUser)).get('/api/config');
      expect(res.status).toBe(200);
      expect(res.body.appTitle).toBe('Metactic AI');
      expect(res.body.customFooter).toBe('');
      expect(res.body.helpAndFaqURL).toBe('/portal/faq');
      expect(res.body.sharedLinksEnabled).toBe(false);
      expect(res.body.publicSharedLinksEnabled).toBe(false);
      expect(res.body.sharedLinksSnapshotFilesEnabled).toBe(false);
      expect(res.body.showBirthdayIcon).toBe(false);
      expect(res.body.bundlerURL).toBe('https://sandpack.internal:8443');
      expect(res.body.staticBundlerURL).toBe('https://sandpack-static.internal:8443');
      expect(res.body.conversationImportMaxFileSize).toBe(52428800);
      expect(res.body.mtLcPolicy).toEqual({
        revision: 'rev-8',
        configRevision: 'cfg-rev-8',
        activeYamlDigest: null,
      });
    });
  });
});
