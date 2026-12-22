import { config } from '../src/config/index.js';
import { migrate } from '../src/infra/migrate.js';

try {
  const applied = await migrate(config.DATABASE_URL);
  console.log(applied.length ? `Applied ${applied.join(', ')}` : 'Database is up to date.');
} catch (err) {
  console.error('Migration failed, nothing was changed:', (err as Error).message);
  process.exitCode = 1;
}
