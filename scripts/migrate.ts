/**
 * Schema migrations (versioned and reversible).
 *
 *   bun scripts/migrate.ts up            # apply all pending migrations
 *   bun scripts/migrate.ts down          # revert the last migration
 *   bun scripts/migrate.ts down --all    # revert everything
 *   bun scripts/migrate.ts status
 */
import { loadConfig } from '../src/infrastructure/config/app-config';
import { createOrm } from '../src/infrastructure/persistence/orm';

const [command = 'up', flag] = process.argv.slice(2);
const config = loadConfig();
const orm = await createOrm(config.database);

try {
  const migrator = orm.migrator;
  switch (command) {
    case 'up': {
      const applied = await migrator.up();
      console.log(applied.length ? `applied: ${applied.map((m) => m.name).join(', ')}` : 'schema is up to date');
      break;
    }
    case 'down': {
      const reverted = flag === '--all' ? await migrator.down({ to: 0 }) : await migrator.down();
      console.log(reverted.length ? `reverted: ${reverted.map((m) => m.name).join(', ')}` : 'nothing to revert');
      break;
    }
    case 'status': {
      const executed = await migrator.getExecuted();
      const pending = await migrator.getPending();
      console.log(`executed: ${executed.map((m) => m.name).join(', ') || '-'}`);
      console.log(`pending:  ${pending.map((m) => m.name).join(', ') || '-'}`);
      break;
    }
    default:
      console.error(`unknown command "${command}" (use up | down [--all] | status)`);
      process.exitCode = 1;
  }
} finally {
  await orm.close(true);
}
