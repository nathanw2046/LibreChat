import { once } from 'node:events';
import { createServer } from 'node:http';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { AddressInfo } from 'node:net';
import { MCPConnection } from '../connection';

test('checks the current MT license before every MCP call on the same connection', async () => {
  const allow = { status: 200, body: { commercial: true, allowed: true } };
  let decision: { status: number; body: { commercial?: boolean; allowed: boolean } } = allow;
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
      response.writeHead(decision.status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(decision.body));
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

    decision = { status: 403, body: { commercial: true, allowed: false } };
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

    // A previous grant must never bridge an outage or an incomplete decision.
    for (const [index, invalid] of [
      { status: 503, body: allow.body },
      { status: 200, body: { allowed: true } },
      { status: 200, body: { commercial: true, allowed: false } },
    ].entries()) {
      decision = invalid;
      await expect(transport.send({ ...call, id: 3 + index })).rejects.toMatchObject({
        status: 503,
        statusCode: 503,
      });
      expect(upstreamCalls).toEqual([call]);
      expect(onMessage).toHaveBeenCalledTimes(1);
    }

    decision = allow;
    const retry = { ...call, id: 6 };
    await transport.send(retry);
    expect(admissionRequests).toHaveLength(6);
    expect(upstreamCalls).toEqual([call, retry]);
    expect(onMessage).toHaveBeenCalledTimes(2);
    expect(onMessage).toHaveBeenLastCalledWith({ jsonrpc: '2.0', id: retry.id, result: summary });

    delete process.env.MT_ADMISSION_TOKEN;
    await expect(transport.send({ ...call, id: 7 })).rejects.toMatchObject({
      status: 503,
      statusCode: 503,
    });
    expect(admissionRequests).toHaveLength(6);
    expect(upstreamCalls).toEqual([call, retry]);
    expect(onMessage).toHaveBeenCalledTimes(2);
  } finally {
    await transport.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
