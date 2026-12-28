// Local LC publisher. Filesystem permissions authorize the host publisher account.
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const MiB = 1024 * 1024;
const MAX_TOOL_ENV_VALUE_LENGTH = 4096;
const ALLOWED_TOOL_ENV_KEYS = Object.freeze([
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
const ALLOWED_TOOL_ENV_KEY_SET = new Set(ALLOWED_TOOL_ENV_KEYS);

function normalizeManagedHttpUrl(rawValue) {
  const trimmed = rawValue.trim();
  if (
    !trimmed ||
    // eslint-disable-next-line no-control-regex
    /[\x00-\x20\x7f]/.test(trimmed) ||
    trimmed.includes('${') ||
    trimmed.includes('{{')
  ) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  return trimmed.replace(/\/+$/, '');
}

/** @type {Map<string, string | undefined>} */
const managedEnvBaseline = new Map();
/** @type {Map<string, string>} */
const managedEnvApplied = new Map();
/** @type {string | null} */
let activeYamlDigest = null;

function resolveConfigPath(configPath) {
  return configPath || process.env.CONFIG_PATH || '/app/librechat.yaml';
}

function resolveToolEnvPath(envFilePath) {
  if (envFilePath) {
    return envFilePath;
  }
  if (process.env.MT_TOOL_ENV_FILE) {
    return process.env.MT_TOOL_ENV_FILE;
  }
  return path.join(path.dirname(resolveConfigPath()), 'mt-tool-env.json');
}

async function applyManagedToolEnv(envFilePath) {
  const targetPath = resolveToolEnvPath(envFilePath);
  const nextManaged = new Map();

  let parsed = null;
  try {
    const raw = await fs.readFile(targetPath, 'utf8');
    parsed = JSON.parse(raw);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      parsed = null;
    }
  }

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    for (const [key, value] of Object.entries(parsed)) {
      if (!ALLOWED_TOOL_ENV_KEY_SET.has(key)) {
        continue;
      }
      if (
        typeof value !== 'string' ||
        value.length > MAX_TOOL_ENV_VALUE_LENGTH ||
        // eslint-disable-next-line no-control-regex
        /[\x00\r\n]/.test(value)
      ) {
        continue;
      }
      if (key === 'RAG_API_URL') {
        const cleanUrl = normalizeManagedHttpUrl(value);
        if (!cleanUrl) {
          continue;
        }
        nextManaged.set(key, cleanUrl);
        continue;
      }
      if (key === 'RAG_API_TOKEN') {
        const cleanToken = value.trim();
        // eslint-disable-next-line no-control-regex
        if (!cleanToken || /[\x00-\x1f\x7f]/.test(cleanToken)) {
          continue;
        }
        nextManaged.set(key, cleanToken);
        continue;
      }
      nextManaged.set(key, value);
    }
  }

  for (const [key, baselineValue] of Array.from(managedEnvBaseline.entries())) {
    const lastApplied = managedEnvApplied.get(key);
    const externallyModified = process.env[key] !== lastApplied;

    if (!nextManaged.has(key)) {
      if (!externallyModified) {
        if (baselineValue === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = baselineValue;
        }
      }
      managedEnvBaseline.delete(key);
      managedEnvApplied.delete(key);
    } else if (externallyModified) {
      managedEnvBaseline.set(key, process.env[key]);
    }
  }

  for (const [key, value] of nextManaged.entries()) {
    if (!managedEnvBaseline.has(key)) {
      managedEnvBaseline.set(key, process.env[key]);
    }
    process.env[key] = value;
    managedEnvApplied.set(key, value);
  }
}

async function refreshActiveYamlDigest(configPath) {
  const targetPath = resolveConfigPath(configPath);
  try {
    const content = await fs.readFile(targetPath);
    activeYamlDigest = crypto.createHash('sha256').update(content).digest('hex');
  } catch {
    activeYamlDigest = null;
  }
  return activeYamlDigest;
}

function getActiveYamlDigest() {
  return activeYamlDigest;
}
const commands = path.join(__dirname, 'MetacticPublisherCommands');
const skillActions = new Set([
  'stage',
  'verify',
  'grant_acl',
  'revoke_acl',
  'personal_delete',
  'cleanup_uncommitted',
]);
const badRequest = () => Object.assign(new Error('Invalid publisher request'), { status: 422 });

async function bodyOf(request, max) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > max) throw badRequest();
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // Fall through to badRequest() below.
  }
  throw badRequest();
}

function fixedCommand(file, marker, input, extra, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(commands, file)], {
      cwd: '/app',
      env: { ...process.env, ...extra },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const output = [];
    let bytes = 0;
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > 12 * MiB) child.kill('SIGKILL');
      else output.push(chunk);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      try {
        if (bytes > 12 * MiB || code !== 0) throw new Error('Publisher operation failed');
        const last = Buffer.concat(output)
          .toString('utf8')
          .split('\n')
          .filter((line) => line.startsWith(marker))
          .pop();
        if (!last) throw new Error('Publisher result missing');
        resolve(JSON.parse(last.slice(marker.length)));
      } catch (err) {
        reject(err);
      }
    });
    child.stdin.end(input);
  });
}

async function probe(input) {
  if (
    (!['validate', 'test'].includes(input.action) &&
      !require('@librechat/api').isGatewayCardProbe(input)) ||
    !input.config ||
    typeof input.config !== 'object'
  )
    throw badRequest();
  if (input.action === 'test') {
    const server = input.server;
    if (
      !server ||
      typeof server.url !== 'string' ||
      server.command != null ||
      server.args != null ||
      (server.type != null && !['http', 'sse', 'streamable-http'].includes(server.type))
    )
      throw badRequest();
    let url;
    try {
      url = new URL(server.url);
    } catch {
      throw badRequest();
    }
    if (!['http:', 'https:'].includes(url.protocol)) throw badRequest();
    // The current LC file owns the allowlist for outgoing connection tests.
    const yaml = require('js-yaml');
    const active = yaml.load(
      await fs.readFile(process.env.CONFIG_PATH || '/app/librechat.yaml', 'utf8'),
    );
    input.config.mcpSettings = active.mcpSettings || {};
  }
  return fixedCommand(
    'probe.cjs',
    'MT_RESULT:',
    JSON.stringify(input),
    { MT_PROBE_STDIN: '1' },
    48000,
  );
}

async function skill({ manifest, blobs = {} }) {
  if (
    !manifest ||
    !skillActions.has(manifest.action) ||
    !blobs ||
    typeof blobs !== 'object' ||
    Array.isArray(blobs)
  )
    throw badRequest();
  const files = manifest.files || [];
  if (!Array.isArray(files) || files.length > 500) throw badRequest();
  const expected = new Set();
  for (const f of files) {
    if (
      !f ||
      typeof f.blob_name !== 'string' ||
      !/^blobs\/[a-zA-Z0-9_-]{1,64}$/.test(f.blob_name) ||
      /[\r\n]/.test(f.blob_name) ||
      expected.has(f.blob_name)
    )
      throw badRequest();
    if (
      f.relative_path != null &&
      (typeof f.relative_path !== 'string' ||
        f.relative_path.includes('\\') ||
        f.relative_path.split('/').some((part) => !part || part === '.' || part === '..'))
    )
      throw badRequest();
    if (
      typeof f.filename !== 'string' ||
      !f.filename ||
      f.filename === '.' ||
      f.filename === '..' ||
      // eslint-disable-next-line no-control-regex
      /[\\/\x00-\x1f]/.test(f.filename)
    )
      throw badRequest();
    expected.add(f.blob_name);
  }
  const entries = Object.entries(blobs);
  if (entries.length !== expected.size || entries.some(([name]) => !expected.has(name)))
    throw badRequest();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mt-publisher-skill-'));
  try {
    await fs.mkdir(path.join(dir, 'blobs'), { mode: 0o700 });
    await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 });
    let total = 0;
    for (const [name, encoded] of entries) {
      if (typeof encoded !== 'string' || encoded.length > 4 * Math.ceil((10 * MiB) / 3))
        throw badRequest();
      const data = Buffer.from(encoded, 'base64');
      total += data.length;
      if (data.length > 10 * MiB || total > 50 * MiB || data.toString('base64') !== encoded)
        throw badRequest();
      await fs.writeFile(path.join(dir, name), data, { flag: 'wx', mode: 0o600 });
    }
    return await fixedCommand(
      'skill.cjs',
      'MT_SKILL_RESULT:',
      undefined,
      { MT_SKILL_STAGE: dir },
      87000,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function removeStaleSocket(socketPath) {
  const stat = await fs.lstat(socketPath).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return;
  if (!stat.isSocket() || stat.uid !== process.getuid())
    throw new Error('Unexpected publisher socket owner or type');
  const live = await new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath);
    client.once('connect', () => {
      client.destroy();
      resolve(true);
    });
    client.once('error', (err) => {
      if (err.code === 'ECONNREFUSED') resolve(false);
      else reject(err);
    });
  });
  if (live) throw new Error('Publisher socket already in use');
  if ((await fs.lstat(socketPath)).ino !== stat.ino) throw new Error('Publisher socket changed');
  await fs.unlink(socketPath);
}

async function startPublisherSocket(socketPath, reload, options = {}) {
  if (process.getuid() === 0) throw new Error('The LC publisher requires a non-root process');
  await applyManagedToolEnv(options.toolEnvPath);
  await refreshActiveYamlDigest(options.configPath);
  await removeStaleSocket(socketPath);
  const handlers = new Map([
    [
      '/reload',
      async () => {
        await applyManagedToolEnv(options.toolEnvPath);
        const report = await reload();
        if (
          !report.cleared ||
          !report.loaded?.ok ||
          ['failed', 'skipped'].includes(report.broadcast)
        ) {
          throw new Error('LC configuration reload failed');
        }
        if (typeof options.onReloadSuccess === 'function') {
          await options.onReloadSuccess(report);
        }
        await refreshActiveYamlDigest(options.configPath);
        return { ok: true, activeYamlDigest: getActiveYamlDigest() };
      },
    ],
    ['/inventory', () => fixedCommand('inventory.cjs', 'MT_NAMES:', undefined, {}, 14000)],
    ['/probe', probe],
    ['/skill', skill],
  ]);
  let active = 0;
  const server = http.createServer(async (req, res) => {
    if (
      req.method === 'POST' &&
      (req.url === '/employee-session' || req.url === '/employee-files') &&
      options.employeeSession
    ) {
      return options.employeeSession(req, res);
    }
    const handler = handlers.get(req.url);
    const reply = (code, value) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(value));
    };
    if (req.method !== 'POST' || !handler) return reply(404, { ok: false });
    if (active >= 4) return reply(503, { ok: false });
    active++;
    try {
      let maxBodyBytes = 1024;
      if (req.url === '/skill') {
        maxBodyBytes = 72 * MiB;
      } else if (req.url === '/probe') {
        maxBodyBytes = 5 * MiB;
      }
      const body = await bodyOf(req, maxBodyBytes);
      reply(200, await handler(body));
    } catch (err) {
      reply(err.status === 422 ? 422 : 503, { ok: false });
    } finally {
      active--;
    }
  });
  server.requestTimeout = 95000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  try {
    await fs.chmod(socketPath, 0o660);
  } catch (err) {
    server.close();
    throw err;
  }
  return server;
}

module.exports = {
  ALLOWED_TOOL_ENV_KEYS,
  applyManagedToolEnv,
  refreshActiveYamlDigest,
  getActiveYamlDigest,
  startPublisherSocket,
};
