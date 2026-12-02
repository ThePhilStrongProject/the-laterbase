import { parseArgs } from 'node:util';
import { AuthStore } from '../auth.ts';
import { openDatabase } from '../db.ts';

const { values } = parseArgs({ options: { db: { type: 'string' } } });
const dbPath = values.db ?? process.env.LATERBASE_DB_PATH ?? 'data/laterbase.db';

/** Read a line from the terminal without echoing it. */
function askHidden(prompt: string): Promise<string> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) {
    // Piped input: read the first line.
    return new Promise((resolve) => {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (chunk) => (data += chunk));
      stdin.on('end', () => resolve(data.split(/\r?\n/)[0] ?? ''));
    });
  }
  return new Promise((resolve) => {
    stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') process.exit(130); // Ctrl+C
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

const password = await askHidden('New password: ');
if (process.stdin.isTTY) {
  const again = await askHidden('Again: ');
  if (again !== password) {
    console.error("The passwords don't match.");
    process.exit(1);
  }
}

const db = openDatabase(dbPath);
try {
  await new AuthStore(db).setPassword(password);
  console.log(`Password set for ${dbPath}. Any existing logins have been signed out.`);
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  db.close();
}
