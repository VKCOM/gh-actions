import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { type TestContext, test } from 'node:test';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { S3 } from './s3.ts';

function setTestCredentials(t: TestContext) {
  for (const [key, value] of Object.entries({
    AWS_ACCESS_KEY_ID: 'test',
    AWS_SECRET_ACCESS_KEY: 'test',
    AWS_REGION: 'us-east-1',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test('serializes Content-Length for generated streams without writing to S3', async (t) => {
  setTestCredentials(t);
  const body = Buffer.from('Привет');
  const handle = t.mock.method(
    NodeHttpHandler.prototype,
    'handle',
    async (request: Parameters<NodeHttpHandler['handle']>[0]) => {
      assert.equal(request.headers['content-length'], String(body.length));
      let contents = '';
      for await (const chunk of request.body) contents += chunk;
      assert.equal(contents, body.toString());
      return { response: { statusCode: 200, headers: {}, body: Readable.from([]) } };
    },
  );
  await new S3('test', undefined).upload(
    { signal: t.signal },
    Readable.from([body]),
    'index.js',
    'text/javascript',
    { ContentLength: body.length },
  );
  assert.equal(handle.mock.callCount(), 1);
});

test('reads and writes publication state at the reserved S3 key', async (t) => {
  setTestCredentials(t);
  let stored: string | undefined;
  t.mock.method(
    NodeHttpHandler.prototype,
    'handle',
    async (request: Parameters<NodeHttpHandler['handle']>[0]) => {
      assert.equal(request.path, '/__esm-deployer/publication-manifest.json');
      if (request.method === 'PUT') {
        assert.equal(request.headers['content-type'], 'application/json');
        assert.equal(request.headers['cache-control'], 'no-store');
        assert.equal(request.headers['x-amz-acl'], undefined);
        stored = String(request.body);
        return { response: { statusCode: 200, headers: {}, body: Readable.from([]) } };
      }

      assert.equal(request.method, 'GET');
      const body = stored ?? '<Error><Code>NoSuchKey</Code><Message>Missing</Message></Error>';
      return {
        response: {
          statusCode: stored === undefined ? 404 : 200,
          headers: {},
          body: Readable.from([Buffer.from(body)]),
        },
      };
    },
  );

  const s3 = new S3('test', undefined);
  const ctx = { signal: t.signal };
  const manifest = JSON.stringify({ version: 1, fingerprints: {} });
  assert.equal(await s3.readPublicationManifest(ctx), undefined);
  await s3.writePublicationManifest(ctx, manifest);
  assert.equal(await s3.readPublicationManifest(ctx), manifest);
});
