import { execSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..');

function fromEnvFile(key: string): string | undefined {
  const file = join(ROOT, '.env');
  if (!existsSync(file)) return undefined;
  const line = readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .find((l) => l.startsWith(`${key}=`));
  return line?.slice(key.length + 1).trim().replace(/^["']|["']$/g, '');
}

/**
 * Points the app at a throwaway schema and Redis database, then creates the
 * tables. Refuses any database that isn't on this machine.
 */
export function prepareE2eEnvironment(): void {
  const base =
    process.env.E2E_DATABASE_URL ??
    process.env.DATABASE_URL ??
    fromEnvFile('DATABASE_URL') ??
    'postgresql://repose:repose@localhost:5432/repose_dev';
  const database = new URL(base);
  if (!['localhost', '127.0.0.1'].includes(database.hostname)) {
    throw new Error('End-to-end tests only run against a local database');
  }
  database.searchParams.set('schema', 'e2e');

  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: database.toString(),
    REDIS_URL: process.env.E2E_REDIS_URL ?? 'redis://localhost:6379/15',
    OTP_DELIVERY_PROVIDER: 'console',
    COMMISSION_RATE: '0.1',
    // Never real keys: the payment provider is replaced in the tests.
    STRIPE_SECRET_KEY: '',
    STRIPE_WEBHOOK_SECRET: '',
    FCM_SERVICE_ACCOUNT_JSON: '',
  });

  execSync('npx prisma migrate deploy', {
    cwd: ROOT,
    env: process.env,
    stdio: 'pipe',
  });
}
