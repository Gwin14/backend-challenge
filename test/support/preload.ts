/**
 * Runs once before the integration / concurrency suites (bun test --preload).
 * Requires the real infrastructure: `bun run infra:up` (PostgreSQL + LocalStack in containers).
 * Recreates the test database schema from the versioned migrations.
 */
import 'reflect-metadata';
import { SQL } from 'bun';
import { createOrm } from '../../src/infrastructure/persistence/orm';
import { baseTestEnv, provisionTestQueues, testConfig } from './harness';

const env = baseTestEnv();
const sql = new SQL(env.DATABASE_URL as string, { max: 1 });
try {
  await sql.unsafe('drop schema if exists public cascade; create schema public;');
} catch (error) {
  console.error(
    `\n[preload] cannot reach the test database (${env.DATABASE_URL}). Start the infrastructure first: bun run infra:up\n`,
  );
  throw error;
} finally {
  await sql.close();
}

const orm = await createOrm(testConfig().database);
try {
  await orm.migrator.up();
} finally {
  await orm.close(true);
}

const health = await fetch(`${env.AWS_ENDPOINT_URL}/_localstack/health`).catch(() => undefined);
if (!health?.ok) {
  throw new Error(`[preload] LocalStack is not reachable at ${env.AWS_ENDPOINT_URL}. Run: bun run infra:up`);
}

// Default test queues (files that need isolation provision their own with queueEnv()).
await provisionTestQueues(testConfig());
