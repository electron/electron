(function () {
  function randomBytes(length) {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return bytes;
  }

  function toErrorInfo(err) {
    if (!err) return { name: 'UnknownError', message: 'Unknown error' };
    return {
      name: err.name || 'Error',
      message: err.message || String(err),
    };
  }

  async function runCreate(rpId) {
    try {
      const cred = await navigator.credentials.create({
        publicKey: {
          challenge: randomBytes(32),
          rp: { id: rpId, name: 'Test' },
          user: {
            id: randomBytes(16),
            name: 'test-user@example.test',
            displayName: 'Test User',
          },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
          authenticatorSelection: {
            userVerification: 'preferred',
            residentKey: 'preferred',
          },
          timeout: 15000,
        },
      });
      return { ok: true, id: cred ? cred.id : null };
    } catch (err) {
      return { ok: false, error: toErrorInfo(err) };
    }
  }

  async function runGet(rpId) {
    try {
      const assertion = await navigator.credentials.get({
        publicKey: {
          challenge: randomBytes(32),
          rpId,
          userVerification: 'preferred',
          timeout: 15000,
        },
      });
      return { ok: true, id: assertion ? assertion.id : null };
    } catch (err) {
      return { ok: false, error: toErrorInfo(err) };
    }
  }

  window.__runWebAuthnChecks = async function runWebAuthnChecks() {
    const rpId = location.hostname;
    const origin = location.origin;

    const createResult = await runCreate(rpId);
    const getResult = await runGet(rpId);

    const summary = {
      origin,
      rpId,
      create: createResult,
      get: getResult,
    };

    const output = document.getElementById('output');
    if (output) {
      output.textContent = JSON.stringify(summary, null, 2);
    }
    return summary;
  };
})();
