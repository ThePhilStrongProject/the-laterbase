import { openDatabase } from '../src/db.ts';
import { TaskService } from '../src/service.ts';

/** A service on a fresh in-memory database, with a clock that ticks one minute per change. */
export function makeService(): TaskService {
  let t = Date.parse('2026-12-01T09:00:00Z');
  return new TaskService(openDatabase(':memory:'), {
    now: () => new Date((t += 60_000)),
  });
}
