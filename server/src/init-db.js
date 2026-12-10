// one-time schema setup for a hosted database: DATABASE_URL=... DB_SSL=1 npm run db:init
import { pool, init } from './db.js';
await init();
console.log('Database tables are ready');
await pool.end();
