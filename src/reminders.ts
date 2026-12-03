import type { DatabaseSync } from 'node:sqlite';
import webpush from 'web-push';
import { LaterbaseError } from './model.ts';
import type { TaskService } from './service.ts';
import { VAPID_SETTING, type SettingsStore } from './settings.ts';

/** A browser's push subscription, as PushManager.subscribe() gives it. */
export type PushSubscriptionInput = { endpoint: string; keys: { p256dh: string; auth: string } };
/** What a notification says, and where tapping it goes. */
export type Notice = { title: string; body: string; url: string };
/** Sends one notification; throws with statusCode 404/410 when the browser has gone. */
export type PushSender = (
  subscription: PushSubscriptionInput,
  payload: string,
  vapid: { subject: string; publicKey: string; privateKey: string },
) => Promise<void>;

const TIME_SETTING = 'reminder_time';
const LAST_SENT_SETTING = 'reminder_last_sent';
const TIME_ZONE_SETTING = 'time_zone';

const webPushSender: PushSender = async (subscription, payload, vapid) => {
  await webpush.sendNotification(subscription, payload, {
    vapidDetails: { subject: vapid.subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
    TTL: 6 * 60 * 60,
  });
};

/**
 * The morning reminder: once a day, at the time chosen in Settings (in the
 * person's time zone), every browser that turned it on gets one notification
 * with what's overdue, due today, back from snooze, and the top priorities.
 * Nothing is sent on a day with nothing to say. The scheduler's tick also
 * wakes snoozed tasks whose day has come.
 */
export class Reminders {
  readonly #db: DatabaseSync;
  readonly #service: TaskService;
  readonly #settings: SettingsStore;
  readonly #send: PushSender;
  readonly #now: () => Date;
  readonly #subject: () => string;

  constructor(
    db: DatabaseSync,
    service: TaskService,
    settings: SettingsStore,
    options: { send?: PushSender; now?: () => Date; subject?: () => string } = {},
  ) {
    this.#db = db;
    this.#service = service;
    this.#settings = settings;
    this.#send = options.send ?? webPushSender;
    this.#now = options.now ?? (() => new Date());
    // Push services want a way to reach whoever runs the server: its https address will do.
    this.#subject = options.subject ?? (() => {
      const url = settings.publicUrl;
      return url?.startsWith('https://') ? url : 'mailto:laterbase@example.invalid';
    });
  }

  /** The public key browsers subscribe with; made the first time it's needed. */
  get publicKey(): string {
    return this.#vapid().publicKey;
  }

  /** "HH:MM" in the person's time zone, or null when reminders are off. */
  get time(): string | null {
    return this.#settings.value(TIME_SETTING);
  }

  setTime(time: string | null): void {
    if (time !== null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new LaterbaseError(400, 'Use a time like 08:00');
    this.#settings.setValue(TIME_SETTING, time);
  }

  get devices(): number {
    return (this.#db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get() as { n: number }).n;
  }

  /** This browser will get the reminder. Its time zone becomes the one "today" is worked out in. */
  subscribe(sub: PushSubscriptionInput, timeZone?: string): void {
    if (timeZone && isTimeZone(timeZone)) this.#settings.setValue(TIME_ZONE_SETTING, timeZone);
    this.#db
      .prepare(
        `INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`,
      )
      .run(sub.endpoint, sub.keys.p256dh, sub.keys.auth, this.#now().toISOString());
    if (this.time === null) this.setTime('08:00');
  }

  unsubscribe(endpoint: string): void {
    this.#db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
  }

  /** What this morning's reminder would say, or null if there's nothing to say. */
  digest(): Notice | null {
    const today = this.#service.today();
    const open = this.#service.listTasks({ statuses: ['open'], limit: 10_000 });
    const overdue = open.filter((t) => t.dueDate && t.dueDate < today);
    const dueToday = open.filter((t) => t.dueDate === today);
    const back = this.#service
      .listEvents({ limit: 200 })
      .filter((e) => e.actor === 'system' && e.summary.includes('back from snooze') && localDay(e.at, this.#settings.timeZone) === today);
    const priorities = open.filter((t) => t.priority !== null).sort((a, b) => a.priority! - b.priority!);
    const lines: string[] = [];
    if (dueToday.length) lines.push(`Due today: ${list(dueToday.map((t) => t.title))}`);
    if (overdue.length) lines.push(`Overdue: ${list(overdue.map((t) => t.title))}`);
    if (back.length) lines.push(`Back from snooze: ${back.length}`);
    if (priorities.length) lines.push(`Priorities: ${list(priorities.map((t) => t.title))}`);
    if (lines.length === 0) return null;
    const title = dueToday.length || overdue.length ? `${dueToday.length + overdue.length} due` : 'Your day';
    return { title: `The Laterbase · ${title}`, body: lines.join('\n'), url: '/#clarity' };
  }

  /** Sends a notification to every browser now; drops ones that have gone. Returns how many got it. */
  async sendAll(notice: Notice): Promise<number> {
    const rows = this.#db.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions').all() as {
      endpoint: string;
      p256dh: string;
      auth: string;
    }[];
    const vapid = { ...this.#vapid(), subject: this.#subject() };
    let sent = 0;
    for (const r of rows) {
      try {
        await this.#send({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }, JSON.stringify(notice), vapid);
        sent++;
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) this.unsubscribe(r.endpoint);
        else console.error('Reminder not sent:', (err as Error).message);
      }
    }
    return sent;
  }

  /** Runs every minute: wakes snoozed tasks, then sends the morning reminder once its time has come. */
  async tick(): Promise<void> {
    this.#service.wakeSnoozed();
    const time = this.time;
    if (time === null || this.devices === 0) return;
    const today = this.#service.today();
    if (this.#settings.value(LAST_SENT_SETTING) === today) return;
    if (localTime(this.#now(), this.#settings.timeZone) < time) return;
    this.#settings.setValue(LAST_SENT_SETTING, today);
    const notice = this.digest();
    if (notice) await this.sendAll(notice);
  }

  #vapid(): { publicKey: string; privateKey: string } {
    const saved = this.#settings.value(VAPID_SETTING);
    if (saved) return JSON.parse(saved) as { publicKey: string; privateKey: string };
    const keys = webpush.generateVAPIDKeys();
    this.#settings.setValue(VAPID_SETTING, JSON.stringify(keys));
    return keys;
  }
}

/** Starts the minute-by-minute scheduler; returns a function that stops it. */
export function startScheduler(reminders: Reminders): () => void {
  const run = () => reminders.tick().catch((err) => console.error('Scheduler:', (err as Error).message));
  run();
  const timer = setInterval(run, 60_000);
  return () => clearInterval(timer);
}

const list = (titles: string[]) => (titles.length > 3 ? `${titles.slice(0, 3).join(', ')} and ${titles.length - 3} more` : titles.join(', '));

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function localTime(at: Date, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
}

function localDay(iso: string, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}
