import { IsolationLevel, MikroORM, type EntityManager, type Options } from '@mikro-orm/postgresql';
import { Migrator } from '@mikro-orm/migrations';
import type { TransactionalRepositories, UnitOfWork } from '../../application/ports/repositories';
import type { AppConfig } from '../config/app-config';
import { translateDatabaseError } from './db-errors';
import { ENTITY_SCHEMAS } from './entities';
import { migrationsList } from './migrations';
import { createRepositories } from './repositories';

export function ormOptions(database: AppConfig['database']): Options {
  return {
    clientUrl: database.url,
    entities: ENTITY_SCHEMAS,
    extensions: [Migrator],
    migrations: {
      migrationsList,
      tableName: 'mikro_orm_migrations',
      transactional: true,
      allOrNothing: true,
      snapshot: false,
    },
    pool: { min: 0, max: database.poolMax },
    // Every unit of work forks its own EntityManager; the global one must never be used directly.
    allowGlobalContext: false,
    debug: false,
  };
}

export async function createOrm(database: AppConfig['database']): Promise<MikroORM> {
  return MikroORM.init(ormOptions(database));
}

/**
 * Transaction boundary backed by MikroORM's `EntityManager.transactional()`.
 *
 * - Isolation READ COMMITTED + explicit row locks (`LockMode.PESSIMISTIC_WRITE` on the wallet row).
 * - `lock_timeout` bounds how long a hot wallet can make a request wait; `statement_timeout` and
 *   `idle_in_transaction_session_timeout` make sure a stuck worker cannot hold locks forever.
 * - Each call forks a clean EntityManager: no identity-map state leaks between units of work.
 */
export class MikroOrmUnitOfWork implements UnitOfWork {
  private readonly sessionSettings: string;

  constructor(
    private readonly orm: MikroORM,
    database: AppConfig['database'],
  ) {
    const lock = Math.trunc(database.lockTimeoutMs);
    const statement = Math.trunc(database.statementTimeoutMs);
    const idle = Math.max(statement * 2, 30_000);
    this.sessionSettings =
      `set local lock_timeout = ${lock}; ` +
      `set local statement_timeout = ${statement}; ` +
      `set local idle_in_transaction_session_timeout = ${idle};`;
  }

  async transactional<T>(work: (repositories: TransactionalRepositories) => Promise<T>): Promise<T> {
    try {
      return await this.orm.em.fork({ clear: true }).transactional(
        async (em: EntityManager) => {
          await em.execute(this.sessionSettings);
          return work(createRepositories(em));
        },
        { isolationLevel: IsolationLevel.READ_COMMITTED },
      );
    } catch (error) {
      throw translateDatabaseError(error);
    }
  }

  async read<T>(work: (repositories: TransactionalRepositories) => Promise<T>): Promise<T> {
    try {
      return await work(createRepositories(this.orm.em.fork({ clear: true })));
    } catch (error) {
      throw translateDatabaseError(error);
    }
  }
}
