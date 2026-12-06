import { once } from 'node:events';
import { createServer } from 'node:http';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { AddressInfo } from 'node:net';
import { MCPConnection } from '../connection';

test('checks the current MT license before every MCP call on the same connection', async () => {
  let licensed = true;
  const admissionRequests: Array<{ authorization: string | undefined; payload: unknown }> = [];
  const upstreamCalls: unknown[] = [];
  const summary = { content: [{ type: 'text', text: 'isolated summary' }] };
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk));
    }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString());
    if (request.url === '/admission') {
      admissionRequests.push({ authorization: request.headers.authorization, payload: body });
      response.writeHead(licensed ? 200 : 403, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ commercial: true, allowed: licensed }));
      return;
    }
    if (request.url === '/mcp') {
      upstreamCalls.push(body);
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({ jsonrpc: '2.0', id: (body as { id: number }).id, result: summary }),
      );
      return;
    }
    response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const base = 'http://127.0.0.1:' + port;
  jest.replaceProperty(process, 'env', {
    ...process.env,
    MT_ADMISSION_URL: base + '/admission',
    MT_ADMISSION_TOKEN: 'test-license-service-token',
  });
  const url = base + '/mcp';
  const connection = new MCPConnection({
    serverName: 'demo',
    serverConfig: { type: 'streamable-http', url },
  });
  const transport = new StreamableHTTPClientTransport(new URL(url));
  const onMessage = jest.fn();
  transport.onmessage = onMessage;
  connection['transport'] = transport;
  connection['patchTransportSend']();
  const call = {
    jsonrpc: '2.0' as const,
    id: 1,
    method: 'tools/call',
    params: { name: 'read_summary', arguments: {} },
  };

  try {
    await transport.send(call);
    expect(upstreamCalls).toEqual([call]);
    expect(onMessage).toHaveBeenCalledWith({ jsonrpc: '2.0', id: call.id, result: summary });

    licensed = false;
    await expect(transport.send({ ...call, id: 2 })).rejects.toMatchObject({
      status: 403,
      statusCode: 403,
    });
    expect(upstreamCalls).toEqual([call]);
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(admissionRequests).toEqual(
      Array.from({ length: 2 }, () => ({
        authorization: 'Bearer test-license-service-token',
        payload: { subject: 'librechat', commercial: true },
      })),
    );
  } finally {
    await transport.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
