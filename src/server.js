let app, config, initDb;
try {
  config = require('./config');
  app = require('./app');
  ({ initDb } = require('./initDb'));
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

(async () => {
  try {
    await initDb();
    app.listen(config.port, () => console.log(`API fiado (PostgreSQL) en :${config.port}`));
  } catch (e) {
    console.error('Error al inicializar el servidor:', e.message);
    process.exit(1);
  }
})();
