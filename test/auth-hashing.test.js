import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword } from '../lib/auth.js';

const fastOpts = { timeCost: 1, memoryCost: 1024, parallelism: 1 };

describe('password hashing', () => {
  it('hashes and verifies a password', async () => {
    const hash = await hashPassword('correct-horse-battery', fastOpts);
    assert.ok(hash.startsWith('$argon2id$'), 'must be argon2id');
    assert.equal(await verifyPassword(hash, 'correct-horse-battery'), true);
  });

  it('rejects a wrong password', async () => {
    const hash = await hashPassword('right', fastOpts);
    assert.equal(await verifyPassword(hash, 'wrong'), false);
  });

  it('produces different hashes for the same password (salt is random)', async () => {
    const a = await hashPassword('same', fastOpts);
    const b = await hashPassword('same', fastOpts);
    assert.notEqual(a, b);
  });

  it('verifyPassword returns false for malformed hash without throwing', async () => {
    assert.equal(await verifyPassword('not-a-real-hash', 'whatever'), false);
  });
});

describe('login miss timing', () => {
  it('decoy hash is a real argon2 hash', async () => {
    const { createCache } = await import('../lib/cache.js');
    const { createAuth } = await import('../lib/auth.js');
    const argon2 = (await import('argon2')).default;
    const cache = createCache(':memory:');
    const auth = createAuth({ db: cache.db, mode: 'multi-user', env: {}, argon2Opts: fastOpts });
    const hash = await auth._decoyHash;
    assert.equal(typeof hash, 'string');
    assert.equal(await argon2.verify(hash, 'x'), false);
    assert.match(hash, /m=1024/);
    assert.match(hash, /t=1/);
  });

  // Counted, not timed: a timing comparison fails whenever the machine is
  // busy during one of the two measurements.
  it('authenticate unknown email runs a full verify', async (t) => {
    const { createCache } = await import('../lib/cache.js');
    const { createAuth } = await import('../lib/auth.js');
    const argon2 = (await import('argon2')).default;
    const cache = createCache(':memory:');
    const auth = createAuth({ db: cache.db, mode: 'multi-user', env: {}, argon2Opts: fastOpts });
    await auth.createUser({ email: 'known@x.y', password: 'right-password' });
    const decoy = await auth._decoyHash;
    const verify = t.mock.method(argon2, 'verify');

    assert.equal(await auth.authenticate('known@x.y', 'wrong-password'), null);
    assert.equal(verify.mock.callCount(), 1);
    assert.notEqual(verify.mock.calls[0].arguments[0], decoy);

    assert.equal(await auth.authenticate('ghost@x.y', 'wrong-password'), null);
    assert.equal(verify.mock.callCount(), 2, 'an unknown email must cost a verify as well');
    assert.deepEqual(verify.mock.calls[1].arguments.slice(0, 2), [decoy, 'wrong-password']);
    assert.equal(await verify.mock.calls[1].result, false);
  });
});
