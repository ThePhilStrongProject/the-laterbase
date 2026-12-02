import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AuthStore, LoginThrottle } from '../src/auth.ts';
import { openDatabase } from '../src/db.ts';

const DAY = 24 * 60 * 60 * 1000;

function store() {
  let now = Date.parse('2026-12-01T09:00:00Z');
  const auth = new AuthStore(openDatabase(':memory:'), { now: () => new Date(now) });
  return { auth, advance: (ms: number) => (now += ms) };
}

describe('AuthStore', () => {
  it('checks the password and refuses short ones', async () => {
    const { auth } = store();
    assert.equal(auth.hasPassword(), false);
    assert.equal(await auth.verifyPassword('anything'), false);
    await assert.rejects(auth.setPassword('short'), /10 characters/);
    await auth.setPassword('a long enough password');
    assert.equal(await auth.verifyPassword('a long enough password'), true);
    assert.equal(await auth.verifyPassword('a long enough passworD'), false);
  });

  it('keeps sessions alive while used and ends them after 90 idle days', async () => {
    const { auth, advance } = store();
    const { token } = auth.createSession('test');
    assert.equal(auth.checkSession(token).valid, true);

    advance(60 * DAY);
    const used = auth.checkSession(token);
    assert.equal(used.valid, true);
    assert.ok(used.renewedUntil, 'using it pushes the expiry back out');

    advance(89 * DAY);
    assert.equal(auth.checkSession(token).valid, true);
    advance(91 * DAY);
    assert.equal(auth.checkSession(token).valid, false);
    assert.equal(auth.checkSession('made-up').valid, false);
  });

  it('signs everyone out when the password changes', async () => {
    const { auth } = store();
    await auth.setPassword('first password here');
    const { token } = auth.createSession('test');
    await auth.setPassword('second password here');
    assert.equal(auth.checkSession(token).valid, false);
  });
});

describe('LoginThrottle', () => {
  it('blocks after too many failures, then forgets them', () => {
    let now = 0;
    const t = new LoginThrottle({ max: 2, windowMs: 1000, now: () => now });
    t.recordFailure('a');
    assert.equal(t.isBlocked('a'), false);
    t.recordFailure('a');
    assert.equal(t.isBlocked('a'), true);
    assert.equal(t.isBlocked('b'), false, 'other addresses are unaffected');
    now = 1001;
    assert.equal(t.isBlocked('a'), false);
  });
});
