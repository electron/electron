import { afterEach, describe, expect, it } from 'vitest';

import { once } from 'node:events';
import * as fs from 'node:fs';
import * as https from 'node:https';
import * as path from 'node:path';
import * as tls from 'node:tls';

import { listen } from './lib/spec-helpers.ts';

const read = (...parts: string[]) => fs.readFileSync(path.join(...parts), 'utf8');

// Node.js permanently blocks the public key of its blocked-ca test fixture,
// so these chains exercise the real compiled-in SPKI blocklist. Read them
// straight from the Node.js checkout (restored from the src artifacts on CI)
// so they stay in step with the compiled-in entry. See
// test/fixtures/keys/Makefile in Node.js for how the chains are built:
//   blocked-ca-leaf -> blocked-ca (intermediate, bundled) -> ca1 (root)
//   blocked-key-leaf -> ca1, where the leaf reuses the blocked key itself
//   agent6 -> ca3 (intermediate, bundled) -> ca1, which has no blocked key
const nodeKeysPath = path.resolve(
  import.meta.dirname,
  '..',
  '..',
  'third_party',
  'electron_node',
  'test',
  'fixtures',
  'keys'
);
const blocklistCA = read(nodeKeysPath, 'ca1-cert.pem');
const blockedIntermediate = {
  key: read(nodeKeysPath, 'blocked-ca-leaf-key.pem'),
  cert: read(nodeKeysPath, 'blocked-ca-leaf-cert.pem')
};
const blockedLeaf = {
  key: read(nodeKeysPath, 'blocked-ca-key.pem'),
  cert: read(nodeKeysPath, 'blocked-key-leaf-cert.pem')
};

const unaffected = {
  key: read(nodeKeysPath, 'agent6-key.pem'),
  cert: read(nodeKeysPath, 'agent6-cert.pem')
};

describe('certificate revocation', () => {
  describe('Node.js TLS', () => {
    let server: https.Server | undefined;

    afterEach(async () => {
      if (server) {
        const s = server;
        server = undefined;
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
    });

    const serve = async (options: { key: string; cert: string }) => {
      server = https.createServer(options, (req, res) => {
        res.setHeader('Connection', 'close');
        res.end('ok');
      });
      return (await listen(server)).port;
    };

    // The fixtures are not all issued for localhost, so skip the hostname
    // check to leave chain verification as the only possible error.
    const connect = async (port: number) => {
      const socket = tls.connect({
        host: '127.0.0.1',
        port,
        servername: 'localhost',
        ca: [blocklistCA],
        checkServerIdentity: () => undefined,
        rejectUnauthorized: false
      });
      try {
        await once(socket, 'secureConnect');
        return socket.authorizationError ? String(socket.authorizationError) : null;
      } finally {
        socket.destroy();
      }
    };

    it('reports a chain through a blocked intermediate key as revoked', async () => {
      const port = await serve(blockedIntermediate);
      await expect(connect(port)).resolves.toBe('CERT_REVOKED');
    });

    it('reports a blocked leaf key as revoked', async () => {
      const port = await serve(blockedLeaf);
      await expect(connect(port)).resolves.toBe('CERT_REVOKED');
    });

    it('fails the handshake when rejectUnauthorized is set', async () => {
      const port = await serve(blockedIntermediate);
      const socket = tls.connect({
        host: '127.0.0.1',
        port,
        servername: 'localhost',
        ca: [blocklistCA],
        rejectUnauthorized: true
      });
      const [err] = await once(socket, 'error');
      socket.destroy();
      expect((err as NodeJS.ErrnoException).code).toBe('CERT_REVOKED');
    });

    it('applies to https.request', async () => {
      const port = await serve(blockedIntermediate);
      const req = https.get({ host: '127.0.0.1', port, servername: 'localhost', ca: [blocklistCA] });
      const [err] = await once(req, 'error');
      expect((err as NodeJS.ErrnoException).code).toBe('CERT_REVOKED');
    });

    it('does not affect chains without a blocked key', async () => {
      const port = await serve(unaffected);
      await expect(connect(port)).resolves.toBeNull();
    });
  });
});
