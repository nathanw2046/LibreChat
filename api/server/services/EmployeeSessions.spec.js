const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Readable } = require('node:stream');
const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
const { employeeFileVersion } = require('@librechat/api');

jest.mock('~/models', () => ({ getFiles: jest.fn(), findOpenIDFamily: jest.fn() }));
jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/server/services/OpenIDFamily', () => ({}));
jest.mock('~/server/utils', () => ({}));
jest.mock('~/server/services/Files/images/resize', () => ({}));
jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: (source) =>
    source === 'local'
      ? { getDownloadStream: require('./Files/Local/crud').getLocalFileStream }
      : undefined,
}));

const { getFiles, findOpenIDFamily } = require('~/models');
const { getAppConfig } = require('~/server/services/Config');

test('restores local binary PDFs and images through the private session service without a browser request', async () => {
  const original = process.env.MT_PUBLISHER_SOCKET;
  const directory = await mkdtemp(join(tmpdir(), 'lc-employee-files-'));
  try {
    process.env.MT_PUBLISHER_SOCKET = join(directory, 'publisher.sock');
    const sessions = require('./EmployeeSessions');
    const paths = { uploads: join(directory, 'uploads'), imageOutput: join(directory, 'images') };
    const binding = {
      applicationId: 'lc',
      familyId: 'family',
      lifecycleRevision: 1,
      appUserId: 'owner',
      openidSubject: 'subject',
      openidIssuer: 'https://issuer.invalid',
      tenantId: 'team',
      expiresAtMs: Date.now() + 60000,
    };
    getAppConfig.mockResolvedValue({
      config: { openIdSessionBinding: { applicationId: 'lc', enabled: true } },
      paths,
    });
    findOpenIDFamily.mockResolvedValue({
      ...binding,
      status: 'live',
      absoluteExpiresAt: new Date(binding.expiresAtMs),
    });
    const pdf = Buffer.from('%PDF-1.4\n%%EOF');
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const rows = [
      {
        _id: 'pdf',
        file_id: '10000000-0000-4000-8000-000000000001',
        updatedAt: new Date(),
        source: 'local',
        type: 'application/pdf',
        filename: 'scan.pdf',
        filepath: '/uploads/owner/scan.pdf',
        bytes: pdf.length,
        text: 'document',
        llmDeliveryPath: 'text',
      },
      {
        _id: 'png',
        file_id: '10000000-0000-4000-8000-000000000002',
        updatedAt: new Date(),
        source: 'local',
        type: 'image/png',
        filename: 'image.png',
        filepath: '/images/owner/image.png',
        bytes: png.length,
        llmDeliveryPath: 'provider',
      },
    ];
    for (const path of Object.values(paths)) await mkdir(join(path, 'owner'), { recursive: true });
    await writeFile(join(paths.uploads, 'owner', 'scan.pdf'), pdf);
    await writeFile(join(paths.imageOutput, 'owner', 'image.png'), png);
    getFiles.mockResolvedValue(rows);
    const files = rows.map((row) => ({
      id: row.file_id,
      ...employeeFileVersion(row),
      binary: row.type === 'application/pdf',
    }));
    const req = Object.assign(
      Readable.from([Buffer.from(JSON.stringify({ op: 'restoreFiles', binding, files }))]),
      { headers: { 'content-type': 'application/json' }, url: '/employee-files', method: 'POST' },
    );
    const res = { writeHead: jest.fn(), end: jest.fn() };
    await sessions.serve(req, res);
    expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
    expect(JSON.parse(res.end.mock.calls[0][0])).toEqual({
      ok: true,
      attachments: [
        {
          id: files[0].id,
          version: files[0].version,
          name: 'scan.pdf',
          kind: 'text',
          content: 'document',
          raw_base64: pdf.toString('base64'),
          mime_type: 'application/pdf',
        },
        {
          id: files[1].id,
          version: files[1].version,
          name: 'image.png',
          kind: 'image',
          content: 'data:image/png;base64,' + png.toString('base64'),
        },
      ],
    });
  } finally {
    if (original === undefined) delete process.env.MT_PUBLISHER_SOCKET;
    else process.env.MT_PUBLISHER_SOCKET = original;
    await rm(directory, { recursive: true, force: true });
  }
});
