import type { MigrationObject } from '@mikro-orm/core';
import { Migration20261125000001_InitialSchema } from './Migration20261125000001_InitialSchema';
import { Migration20261125000002_IntegrityTriggers } from './Migration20261125000002_IntegrityTriggers';

/**
 * Explicit, ordered migration list (no filesystem globbing): works the same from source, from a bundle
 * and inside the container. Names are what `mikro_orm_migrations` records.
 */
export const migrationsList: MigrationObject[] = [
  { name: 'Migration20261125000001_InitialSchema', class: Migration20261125000001_InitialSchema },
  { name: 'Migration20261125000002_IntegrityTriggers', class: Migration20261125000002_IntegrityTriggers },
];
