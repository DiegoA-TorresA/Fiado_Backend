const { Pool, types } = require('pg');
const { db: cfg } = require('./config');

// Mantener DATE como texto 'AAAA-MM-DD' y NUMERIC/BIGINT como números JS
types.setTypeParser(1082, val => val);
types.setTypeParser(1700, val => (val === null ? null : Number(val)));
types.setTypeParser(20, val => (val === null ? null : Number(val)));

const pool = new Pool({ ...cfg, max: 10 });

pool.tx = async fn => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

module.exports = pool;
