const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const e = process.env;
const name = e.DB_NAME;

(async () => {
  if (!name || !name.endsWith('_test')) throw new Error('DB_NAME debe terminar en _test (se borra y recrea)');
  if (!/^[a-zA-Z0-9_]+$/.test(name)) throw new Error('DB_NAME contiene caracteres no permitidos');

  const baseCfg = {
    host: e.DB_HOST || '127.0.0.1',
    port: +e.DB_PORT || 5432,
    user: e.DB_USER || 'postgres',
    password: e.DB_PASS || '',
  };

  const admin = new Client({ ...baseCfg, database: 'postgres' });
  await admin.connect();
  await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]);
  await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
  await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();

  const testClient = new Client({ ...baseCfg, database: name });
  await testClient.connect();
  await testClient.query(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
  await testClient.end();
  console.log('BD de pruebas PostgreSQL lista:', name);
})().catch(x => {
  console.error(x.message);
  process.exit(1);
});
