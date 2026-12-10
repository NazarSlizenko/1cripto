/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import 'dotenv/config';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export const isDatabaseConfigured = (): boolean => {
  return Boolean(
    process.env.SQL_HOST &&
      process.env.SQL_USER &&
      process.env.SQL_PASSWORD &&
      process.env.SQL_DB_NAME
  );
};

function isExpectedIdleDisconnect(err: any): boolean {
  const msg = String(err?.message || err || '').toLowerCase();
  const code = String(err?.code || '').toUpperCase();
  return (
    msg.includes('connection terminated') ||
    msg.includes('terminating connection') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('epipe') ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'EPIPE' ||
    code === '57P01' ||
    code === '57P02' ||
    code === '57P03'
  );
}

export const createPool = () => {
  if (!global._postgresPool) {
    const sqlHost = process.env.SQL_HOST;
    const useSsl =
      Boolean(sqlHost) &&
      !sqlHost!.startsWith('/') &&
      sqlHost !== 'localhost' &&
      sqlHost !== '127.0.0.1';

    global._postgresPool = new Pool({
      host: sqlHost,
      user: process.env.SQL_USER,
      password: process.env.SQL_PASSWORD,
      database: process.env.SQL_DB_NAME,
      // Небольшой пул для экономии RAM (512 MB на Render Free)
      max: 5,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 15000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
      allowExitOnIdle: true,
      ssl: useSsl ? { rejectUnauthorized: false } : undefined,
    });

    global._postgresPool.on('error', (err) => {
      const msg = err?.message || String(err);
      if (isExpectedIdleDisconnect(err)) {
        // Сервер БД закрыл простаивающее соединение (scale-to-zero / таймаут) — pg.Pool переподключится при следующем запросе
        console.warn(`[DB] Idle pool client disconnected (${msg}); will reconnect on next query.`);
      } else {
        console.warn(`[DB] Pool client warning: ${msg}`);
      }
    });
  }
  return global._postgresPool;
};

const pool = createPool();
export const db = drizzle(pool, { schema });
