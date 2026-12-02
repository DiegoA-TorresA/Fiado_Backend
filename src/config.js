require('dotenv').config();
const e = process.env;

const required = e.DATABASE_URL
  ? ['JWT_SECRET']
  : ['JWT_SECRET', 'DB_HOST', 'DB_USER', 'DB_NAME'];
const miss = required.filter(k => !e[k]);
if (miss.length) throw new Error('Configuración incompleta. Faltan: ' + miss.join(', '));
if (e.JWT_SECRET.length < 16) throw new Error('JWT_SECRET debe tener al menos 16 caracteres');

const resolveSsl = () => {
  if (e.DB_SSL === 'true') return { rejectUnauthorized: false };
  if (e.DB_SSL === 'false') return false;
  if (e.DATABASE_URL && (e.DATABASE_URL.includes('sslmode=require') || e.DATABASE_URL.includes('.render.com'))) {
    return { rejectUnauthorized: false };
  }
  return false;
};

module.exports = {
  port: +e.PORT || 4000,
  jwtSecret: e.JWT_SECRET,
  loginMax: +e.LOGIN_MAX || 10,
  corsOrigins: (e.CORS_ORIGINS || 'http://localhost:3000').split(',').map(s => s.trim()).filter(Boolean),
  db: e.DATABASE_URL
    ? { connectionString: e.DATABASE_URL, ssl: resolveSsl() }
    : {
        host: e.DB_HOST,
        port: +e.DB_PORT || 5432,
        user: e.DB_USER,
        password: e.DB_PASS || '',
        database: e.DB_NAME,
        ssl: resolveSsl(),
      },
};
