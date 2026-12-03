import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openDatabase } from '../src/db.ts';
import { Reminders, type PushSender } from '../src/reminders.ts';
import { TaskService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';

const SUB = { endpoint: 'https://push.example.com/abc', keys: { p256dh: 'p', auth: 'a' } };

function setup(start: string) {
  let now = Date.parse(start);
  const db = openDatabase(':memory:');
  const settings = new SettingsStore(db);
  const clock = () => new Date(now);
  const service = new TaskService(db, { now: clock, timeZone: () => settings.timeZone });
  const sent: { endpoint: string; payload: any }[] = [];
  let fail: number | null = null;
  const send: PushSender = async (sub, payload) => {
    if (fail) throw Object.assign(new Error('gone'), { statusCode: fail });
    sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
  };
  const reminders = new Reminders(db, service, settings, { send, now: clock });
  return {
    service,
    settings,
    reminders,
    sent,
    at: (iso: string) => (now = Date.parse(iso)),
    failWith: (status: number | null) => (fail = status),
  };
}

describe('morning reminders', () => {
  it('sends once a day at the chosen time, in their time zone, with what needs them', async () => {
    const t = setup('2026-12-04T06:00:00Z');
    t.reminders.subscribe(SUB, 'Europe/London');
    assert.equal(t.reminders.time, '08:00', 'turning it on picks a morning time');
    t.service.createTask({ title: 'Call the bank', dueDate: '2026-12-04' }, 'web');
    t.service.createTask({ title: 'Insurance', dueDate: '2026-12-01' }, 'web');
    const p = t.service.createTask({ title: 'Gasket', dueDate: null }, 'web');
    t.service.updateTask(p.id, { prioritised: true }, 'web');
    t.service.createTask({ title: 'Raffle', deferUntil: '2026-12-04' }, 'web');

    await t.reminders.tick();
    assert.equal(t.sent.length, 0, 'not before 08:00');
    assert.equal(t.service.listTasks({ q: 'Raffle' })[0]!.status, 'open', 'but snoozed tasks wake on the day');

    t.at('2026-12-04T08:01:00Z');
    await t.reminders.tick();
    assert.equal(t.sent.length, 1);
    assert.deepEqual(t.sent[0]!.payload.body.split('\n'), [
      'Due today: Call the bank',
      'Overdue: Insurance',
      'Back from snooze: 1',
      'Priorities: Gasket',
    ]);
    await t.reminders.tick();
    assert.equal(t.sent.length, 1, 'only once a day');
  });

  it('stays quiet on a day with nothing to say, and forgets browsers that have gone', async () => {
    const t = setup('2026-12-04T09:00:00Z');
    t.reminders.subscribe(SUB, 'UTC');
    await t.reminders.tick();
    assert.equal(t.sent.length, 0);
    t.failWith(410);
    assert.equal(await t.reminders.sendAll({ title: 'x', body: 'y', url: '/' }), 0);
    assert.equal(t.reminders.devices, 0);
  });

  it('checks the time', () => {
    const t = setup('2026-12-04T09:00:00Z');
    assert.throws(() => t.reminders.setTime('8am'));
    t.reminders.setTime(null);
    assert.equal(t.reminders.time, null);
    assert.match(t.reminders.publicKey, /^[A-Za-z0-9_-]{40,}$/);
  });
});
