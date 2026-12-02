require('dotenv').config();
const db = require('../src/db');
const { initDb } = require('../src/initDb');

(async () => {
  try {
    await initDb();
    console.log('Administrador global configurado. No se imprimieron sus credenciales.');
  } finally {
    await db.end();
  }
})().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
