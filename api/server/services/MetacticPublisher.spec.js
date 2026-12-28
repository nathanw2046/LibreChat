const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {
  ALLOWED_TOOL_ENV_KEYS,
  applyManagedToolEnv,
  refreshActiveYamlDigest,
  getActiveYamlDigest,
  startPublisherSocket,
} = require('./MetacticPublisher');

async function requestJson(socketPath, endpoint, body = '{}', method = 'POST') {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: endpoint, method }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = null;
        }
        resolve({ statusCode: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function request(socketPath, endpoint, body = '{}', method = 'POST') {
  const { statusCode } = await requestJson(socketPath, endpoint, body, method);
  return statusCode;
}

describe('local publisher socket & managed tool environment', () => {
  let dir, socket, server;
  const reload = jest.fn();
  const savedToolEnv = {};

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mt-lc-publisher-test-'));
    socket = path.join(dir, 'control.sock');
    reload.mockReset();
    for (const key of [...ALLOWED_TOOL_ENV_KEYS, 'MT_TOOL_ENV_FILE', 'CONFIG_PATH', 'UNSAFE_KEY']) {
      savedToolEnv[key] = process.env[key];
      delete process.env[key];
    }
    // CI containers may run Jest as root. The root guard is also tested independently.
    if (process.getuid() === 0) jest.spyOn(process, 'getuid').mockReturnValue(1000);
    server = await startPublisherSocket(socket, reload, {
      toolEnvPath: path.join(dir, 'mt-tool-env.json'),
      configPath: path.join(dir, 'librechat.yaml'),
    });
  });

  afterEach(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
      server = null;
    }
    await applyManagedToolEnv(path.join(dir, 'nonexistent-tool-env.json'));
    await refreshActiveYamlDigest(path.join(dir, 'nonexistent-librechat.yaml'));
    for (const [key, value] of Object.entries(savedToolEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    jest.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('exposes only the private socket and reports the real native reload result', async () => {
    expect((await fs.stat(socket)).mode & 0o777).toBe(0o660);
    reload.mockResolvedValueOnce({ cleared: true, loaded: { ok: true }, broadcast: 'local' });
    expect(await request(socket, '/reload')).toBe(200);
    reload.mockResolvedValueOnce({ cleared: true, loaded: { ok: false } });
    expect(await request(socket, '/reload')).toBe(503);
    expect(await request(socket, '/other')).toBe(404);
    expect(await request(socket, '/reload', undefined, 'GET')).toBe(404);
    expect(await request(socket, '/reload', '[')).toBe(422);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('rejects command probes and malformed file metadata before spawning work', async () => {
    const probe = { action: 'test', config: {}, server: { type: 'stdio', command: 'sample' } };
    expect(await request(socket, '/probe', JSON.stringify(probe))).toBe(422);
    const manifest = { action: 'stage', files: [{ blob_name: 'blobs/a', filename: '../file' }] };
    expect(await request(socket, '/skill', JSON.stringify({ manifest }))).toBe(422);
  });

  it('refuses to start as root or replace an ordinary file', async () => {
    const occupied = path.join(dir, 'file');
    await fs.writeFile(occupied, 'keep');
    await expect(startPublisherSocket(occupied, reload)).rejects.toThrow('owner or type');
    expect(await fs.readFile(occupied, 'utf8')).toBe('keep');
    jest.spyOn(process, 'getuid').mockReturnValue(0);
    await expect(startPublisherSocket(path.join(dir, 'next'), reload)).rejects.toThrow('non-root');
  });

  it('exports exactly 12 tool env keys and enforces allowlist, URL/token safety, size, NUL, and baseline restoration', async () => {
    expect(ALLOWED_TOOL_ENV_KEYS).toEqual([
      'LIBRECHAT_CODE_BASEURL',
      'LIBRECHAT_CODE_API_KEY',
      'CODEAPI_AUTH_PROVIDER',
      'CODEAPI_JWT_ENABLED',
      'IMAGE_GEN_OAI_API_KEY',
      'IMAGE_GEN_OAI_BASEURL',
      'IMAGE_GEN_OAI_MODEL',
      'SD_WEBUI_URL',
      'WOLFRAM_APP_ID',
      'RAG_API_URL',
      'RAG_API_TOKEN',
      'MT_LC_MCP_WRITE_APPROVAL',
    ]);

    const envFile = path.join(dir, 'custom-tool-env.json');
    process.env.WOLFRAM_APP_ID = 'boot-wolfram-id';
    process.env.MT_LC_MCP_WRITE_APPROVAL = 'true';
    delete process.env.SD_WEBUI_URL;
    delete process.env.RAG_API_URL;
    delete process.env.RAG_API_TOKEN;

    await fs.writeFile(
      envFile,
      JSON.stringify({
        WOLFRAM_APP_ID: 'managed-wolfram-1',
        MT_LC_MCP_WRITE_APPROVAL: 'false',
        SD_WEBUI_URL: 'http://sd.internal:7860',
        RAG_API_URL: 'http://mt-api:8180/api/v1/integrations/librechat/document-parser/',
        RAG_API_TOKEN: '  mt-rag-bridge-token-123  ',
        LIBRECHAT_CODE_API_KEY: 'bad\u0000nul',
        LIBRECHAT_CODE_BASEURL: 'x'.repeat(4097),
        IMAGE_GEN_OAI_MODEL: 12345,
        UNSAFE_KEY: 'must-be-ignored',
        NODE_OPTIONS: '--require /tmp/evil.js',
      }),
      'utf8',
    );

    await applyManagedToolEnv(envFile);
    expect(process.env.WOLFRAM_APP_ID).toBe('managed-wolfram-1');
    expect(process.env.MT_LC_MCP_WRITE_APPROVAL).toBe('false');
    expect(process.env.SD_WEBUI_URL).toBe('http://sd.internal:7860');
    expect(process.env.RAG_API_URL).toBe(
      'http://mt-api:8180/api/v1/integrations/librechat/document-parser',
    );
    expect(process.env.RAG_API_TOKEN).toBe('mt-rag-bridge-token-123');
    expect(process.env.LIBRECHAT_CODE_API_KEY).toBeUndefined();
    expect(process.env.LIBRECHAT_CODE_BASEURL).toBeUndefined();
    expect(process.env.IMAGE_GEN_OAI_MODEL).toBeUndefined();
    expect(process.env.UNSAFE_KEY).toBeUndefined();

    // Reject malformed / dangerous RAG_API_URL and header-injecting RAG_API_TOKEN
    for (const badRagUrl of [
      'javascript:alert(1)',
      'ftp://files.internal/rag',
      'http://user:pass@mt-api:8180/rag',
      'http://mt-api:8180/${EVIL}',
      'http://mt-api:8180/rag with spaces',
      'http://mt-api:8180/rag\r\nX-Injected: 1',
    ]) {
      await fs.writeFile(
        envFile,
        JSON.stringify({
          RAG_API_URL: badRagUrl,
          RAG_API_TOKEN: 'bad\r\ntoken',
        }),
        'utf8',
      );
      await applyManagedToolEnv(envFile);
      expect(process.env.RAG_API_URL).toBeUndefined();
      expect(process.env.RAG_API_TOKEN).toBeUndefined();
      expect(process.env.MT_LC_MCP_WRITE_APPROVAL).toBe('true');
    }

    // Update WOLFRAM_APP_ID a second time, omit SD_WEBUI_URL -> SD_WEBUI_URL deleted, WOLFRAM baseline kept
    await fs.writeFile(
      envFile,
      JSON.stringify({
        WOLFRAM_APP_ID: 'managed-wolfram-2',
        MT_LC_MCP_WRITE_APPROVAL: 'false',
      }),
      'utf8',
    );
    await applyManagedToolEnv(envFile);
    expect(process.env.WOLFRAM_APP_ID).toBe('managed-wolfram-2');
    expect(process.env.MT_LC_MCP_WRITE_APPROVAL).toBe('false');
    expect(process.env.SD_WEBUI_URL).toBeUndefined();

    // Delete mt-tool-env.json -> WOLFRAM_APP_ID restored to original startup value!
    await fs.unlink(envFile);
    await applyManagedToolEnv(envFile);
    expect(process.env.WOLFRAM_APP_ID).toBe('boot-wolfram-id');
    expect(process.env.MT_LC_MCP_WRITE_APPROVAL).toBe('true');
    expect(process.env.SD_WEBUI_URL).toBeUndefined();
  });

  it('computes activeYamlDigest, applies tool env, and invokes onReloadSuccess on /reload', async () => {
    await new Promise((resolve) => server.close(resolve));
    server = null;

    const yamlPath = path.join(dir, 'librechat.yaml');
    const toolEnvPath = path.join(dir, 'mt-tool-env.json');
    const initialYaml = 'version: 1.3.19\ncache: true\n';
    await fs.writeFile(yamlPath, initialYaml, 'utf8');
    await fs.writeFile(toolEnvPath, JSON.stringify({ IMAGE_GEN_OAI_MODEL: 'gpt-image-1' }), 'utf8');

    const initialDigest = crypto.createHash('sha256').update(initialYaml).digest('hex');
    const callOrder = [];
    const onReloadSuccess = jest.fn(async (report) => {
      callOrder.push(`onReloadSuccess:${report.broadcast}`);
    });
    reload.mockImplementation(async () => {
      callOrder.push(`reload:${process.env.SD_WEBUI_URL || 'none'}`);
      return { cleared: true, loaded: { ok: true }, broadcast: 'local' };
    });

    const customSocket = path.join(dir, 'reload-test.sock');
    server = await startPublisherSocket(customSocket, reload, {
      toolEnvPath,
      configPath: yamlPath,
      onReloadSuccess,
    });

    expect(getActiveYamlDigest()).toBe(initialDigest);
    expect(process.env.IMAGE_GEN_OAI_MODEL).toBe('gpt-image-1');

    const updatedYaml = 'version: 1.3.19\ncache: true\ninterface:\n  modelSelect: true\n';
    const updatedDigest = crypto.createHash('sha256').update(updatedYaml).digest('hex');
    await fs.writeFile(yamlPath, updatedYaml, 'utf8');
    await fs.writeFile(
      toolEnvPath,
      JSON.stringify({ SD_WEBUI_URL: 'http://sd-live:7860' }),
      'utf8',
    );

    const res = await requestJson(customSocket, '/reload');
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      activeYamlDigest: updatedDigest,
    });
    expect(getActiveYamlDigest()).toBe(updatedDigest);
    expect(process.env.SD_WEBUI_URL).toBe('http://sd-live:7860');
    expect(process.env.IMAGE_GEN_OAI_MODEL).toBeUndefined();
    expect(onReloadSuccess).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(['reload:http://sd-live:7860', 'onReloadSuccess:local']);

    // When reload fails, onReloadSuccess must NOT execute
    reload.mockResolvedValueOnce({ cleared: true, loaded: { ok: false }, broadcast: 'skipped' });
    const failedRes = await requestJson(customSocket, '/reload');
    expect(failedRes.statusCode).toBe(503);
    expect(onReloadSuccess).toHaveBeenCalledTimes(1);
  });
});
