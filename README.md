# Fiado_Backend (API REST + PostgreSQL)

Backend de **Fiado – créditos barriales** (Express + Node.js + PostgreSQL + Decimal.js), listo para desplegar en **Render** junto con **Render PostgreSQL**.

## Despliegue en Render (paso a paso)
1. Sube este repositorio a GitHub como `Fiado_Backend`.
2. En [Render](https://dashboard.render.com), crea una base **New → PostgreSQL** (plan Free).
3. Copia su **Internal Database URL**.
4. Crea un **New → Web Service** (plan Free) conectado a `Fiado_Backend`:
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/api/health`
5. Configura estas **Environment Variables**:
   - `DATABASE_URL`: *(pega la Internal Database URL de tu PostgreSQL en Render)*
   - `JWT_SECRET`: *(una clave aleatoria de al menos 32 caracteres)*
   - `CORS_ORIGINS`: `https://<TU-USUARIO>.github.io` *(solo el origen, sin `/Fiado_Frontend`)*
   - `LOGIN_MAX`: `20`
   - `SUPERADMIN_DOCUMENT_TYPE`: `DNI`
   - `SUPERADMIN_DOCUMENT`: `00000001`
   - `SUPERADMIN_EMAIL`: `admin@fiado.local`
   - `SUPERADMIN_PASSWORD`: *(tu contraseña de al menos 12 caracteres, sin el DNI)*
6. Al arrancar por primera vez, el servidor crea automáticamente las 9 tablas (`schema.sql`) y siembra la cuenta `SUPERADMIN` sin requerir consola Shell.

*(También incluye `render.yaml` por si prefieres crear ambos recursos de una vez con **New → Blueprint**).*

## Pruebas
- `npm test`: 20 pruebas unitarias del motor financiero y seguridad de la API (sin BD).
- `npm run test:integration`: 6 pruebas de integración contra PostgreSQL (requiere `.env.test` basado en `.env.test.example`).
