// Stand-in for @vispho/database/test-db: points the tests at this project's own test database
// and applies the migrations before the run. Adapted from the original: same contract, one
// fixed source for the base URL (this project's .env), no cross-package race handling.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TEST_DATABASE_NAME = 'odev_test';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

export function withDatabaseName(url: string, name: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

function readDatabaseUrlFromEnvFile(): string | null {
  const envFile = join(projectRoot, '.env');
  if (!existsSync(envFile)) {
    return null;
  }
  const match = readFileSync(envFile, 'utf8').match(/^\s*DATABASE_URL\s*=\s*"?([^"\n\r]+)"?/m);
  return match?.[1]?.trim() ?? null;
}

export function resolveTestDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.DATABASE_URL ?? readDatabaseUrlFromEnvFile();
  if (base === undefined || base === null || base.length === 0) {
    throw new Error('DATABASE_URL not found: create .env from .env.example');
  }
  return withDatabaseName(base, TEST_DATABASE_NAME);
}

export default function setup(): void {
  const url = resolveTestDatabaseUrl();
  try {
    execFileSync(
      process.execPath,
      [join(projectRoot, 'node_modules', 'prisma', 'build', 'index.js'), 'migrate', 'deploy'],
      { cwd: projectRoot, env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' },
    );
  } catch (error) {
    const stderr =
      error instanceof Error && 'stderr' in error ? String(Reflect.get(error, 'stderr')) : '';
    throw new Error(
      `[test-db] prisma migrate deploy failed (${TEST_DATABASE_NAME}). Is Postgres up? (npm run db:up)\n${stderr}`,
      { cause: error },
    );
  }
}
