const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { startPublisherSocket } = require('./MetacticPublisher');

async function request(socketPath, endpoint, body = '{}', method = 'POST') {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: endpoint, method }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('local publisher socket', () => {
  let dir, socket, server;
  const reload = jest.fn();
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mt-lc-publisher-test-'));
    socket = path.join(dir, 'control.sock');
    reload.mockReset();
    // CI containers may run Jest as root. The root guard is also tested independently.
    if (process.getuid() === 0) jest.spyOn(process, 'getuid').mockReturnValue(1000);
    server = await startPublisherSocket(socket, reload);
  });
  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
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
});
