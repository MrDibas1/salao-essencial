import type { D1Database, Fetcher, ExecutionContext } from '@cloudflare/workers-types';

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag',
};

const NO_CACHE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
  Pragma: 'no-cache',
  Expires: '0',
};

// Helper: JSON Response com cabeçalhos anti-cache estrito para sincronização imediata
function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...NO_CACHE_HEADERS,
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function errorResponse(message: string, status = 500): Response {
  return jsonResponse({ error: message, success: false }, status);
}

interface TableCursor {
  ts: number;
  id: string;
}

interface SyncCursor {
  v: 1;
  c: TableCursor;
  a: TableCursor;
  p: TableCursor;
  s: TableCursor;
}

const EMPTY_TABLE_CURSOR: TableCursor = { ts: 0, id: '' };

function encodeCursor(cursor: SyncCursor): string {
  const json = JSON.stringify(cursor);
  return btoa(json).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function isValidTableCursor(val: unknown): val is TableCursor {
  return (
    typeof val === 'object' &&
    val !== null &&
    typeof (val as TableCursor).ts === 'number' &&
    Number.isFinite((val as TableCursor).ts) &&
    typeof (val as TableCursor).id === 'string'
  );
}

function decodeCursor(raw: string | null): SyncCursor | null {
  if (!raw) return null;
  try {
    const normalized = raw.replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 ? '='.repeat(4 - (normalized.length % 4)) : '';
    const parsed = JSON.parse(atob(normalized + pad));
    if (
      parsed?.v === 1 &&
      isValidTableCursor(parsed.c) &&
      isValidTableCursor(parsed.a) &&
      isValidTableCursor(parsed.p) &&
      isValidTableCursor(parsed.s)
    ) {
      return parsed as SyncCursor;
    }
  } catch {
    // Cursor inválido ou legado -> fallback seguro para carga completa
  }
  return null;
}

function stripSyncCols(row: any): Record<string, unknown> {
  const { updated_at: _u, deleted_at: _d, ...rest } = row;
  return rest;
}

function formatClientRow(row: any) {
  return {
    ...stripSyncCols(row),
    isDemo: Boolean(row.isDemo),
  };
}

function formatProductRow(row: any) {
  return {
    ...stripSyncCols(row),
    isDemo: Boolean(row.isDemo),
  };
}

function formatAppointmentRow(row: any) {
  let parsedPhotos: any = null;
  if (row.photoUrls) {
    try {
      parsedPhotos = JSON.parse(row.photoUrls);
    } catch {
      parsedPhotos = null;
    }
  }
  let beforePhotoUrl = row.beforePhotoUrl || undefined;
  let afterPhotoUrl = row.afterPhotoUrl || undefined;
  let photoUrls: string[] = [];

  if (parsedPhotos) {
    if (Array.isArray(parsedPhotos)) {
      photoUrls = parsedPhotos;
      if (!beforePhotoUrl) beforePhotoUrl = parsedPhotos[0];
      if (!afterPhotoUrl && parsedPhotos.length > 1) afterPhotoUrl = parsedPhotos[1];
    } else if (typeof parsedPhotos === 'object') {
      if (parsedPhotos.before) beforePhotoUrl = parsedPhotos.before;
      if (parsedPhotos.after) afterPhotoUrl = parsedPhotos.after;
      if (Array.isArray(parsedPhotos.urls)) photoUrls = parsedPhotos.urls;
    }
  }

  let parsedFormula: unknown = undefined;
  if (row.colorFormula) {
    try {
      parsedFormula = JSON.parse(row.colorFormula);
    } catch {
      parsedFormula = undefined;
    }
  }

  return {
    ...stripSyncCols(row),
    isDemo: Boolean(row.isDemo),
    hasColorInfo: Boolean(row.hasColorInfo),
    colorFormula: parsedFormula,
    beforePhotoUrl,
    afterPhotoUrl,
    photoUrls,
  };
}

function nextTableCursor(prev: TableCursor, rows: any[]): TableCursor {
  if (!rows || rows.length === 0) return prev;
  const last = rows[rows.length - 1];
  return {
    ts: Number(last.updated_at || prev.ts),
    id: String(last.id || prev.id),
  };
}

function fnv1aHash(str: string): string {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

async function hashPassword(password: string): Promise<string> {
  const enc = new TextEncoder();
  const salt = 'salao_essencial_salt_2026';
  const data = enc.encode(password + salt);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // OPTIONS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: CORS_HEADERS,
      });
    }

    // Se não for rota da API, entrega os arquivos estáticos do frontend SPA
    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }

    try {
      // -------------------------------------------------------------
      // AUTENTICAÇÃO: POST /api/auth/login
      // -------------------------------------------------------------
      if (url.pathname === '/api/auth/login' && request.method === 'POST') {
        const body = (await request.json()) as any;
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '').trim();

        if (!email || !password) {
          return jsonResponse({ success: false, error: 'E-mail e senha são obrigatórios' }, 400);
        }

        // Auto-seed admin se tabela users estiver vazia
        const countRes = await env.DB.prepare('SELECT COUNT(*) as count FROM users').first<{ count: number }>();
        if (!countRes || countRes.count === 0) {
          const defaultHash = await hashPassword('essencial2026');
          const now = new Date().toISOString();
          await env.DB.prepare(`
            INSERT INTO users (id, name, email, passwordHash, role, avatarUrl, createdAt, updatedAt)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            'usr-clarice-admin',
            'Clarice Dalla Costa',
            'clarice@salaoessencial.com',
            defaultHash,
            'admin',
            'https://images.unsplash.com/photo-1544005313-94ddf0286df2?auto=format&fit=crop&w=300&q=80',
            now,
            now
          ).run();
        }

        const user = await env.DB.prepare('SELECT * FROM users WHERE LOWER(email) = ?').bind(email).first<any>();
        if (!user) {
          return jsonResponse({ success: false, error: 'E-mail ou senha incorretos' }, 401);
        }

        const inputHash = await hashPassword(password);
        if (user.passwordHash !== inputHash) {
          return jsonResponse({ success: false, error: 'E-mail ou senha incorretos' }, 401);
        }

        const sessionToken = `ses_${crypto.randomUUID()}_${Date.now()}`;

        return jsonResponse({
          success: true,
          token: sessionToken,
          user: {
            id: user.id,
            name: user.name,
            email: user.email,
            role: user.role || 'admin',
            avatarUrl: user.avatarUrl,
            createdAt: user.createdAt,
          },
        });
      }

      // -------------------------------------------------------------
      // AUTENTICAÇÃO: POST /api/auth/change-password
      // -------------------------------------------------------------
      if (url.pathname === '/api/auth/change-password' && request.method === 'POST') {
        const body = (await request.json()) as any;
        const email = String(body.email || '').trim().toLowerCase();
        const currentPassword = String(body.currentPassword || '').trim();
        const newPassword = String(body.newPassword || '').trim();

        if (!email || !currentPassword || !newPassword) {
          return jsonResponse({ success: false, error: 'Todos os campos são obrigatórios' }, 400);
        }

        if (newPassword.length < 6) {
          return jsonResponse({ success: false, error: 'A nova senha deve ter no mínimo 6 caracteres' }, 400);
        }

        // Auto-seed admin se tabela users estiver vazia
        const countRes = await env.DB.prepare('SELECT COUNT(*) as count FROM users').first<{ count: number }>();
        if (!countRes || countRes.count === 0) {
          const defaultHash = await hashPassword('essencial2026');
          const now = new Date().toISOString();
          await env.DB.prepare(`
            INSERT INTO users (id, name, email, passwordHash, role, avatarUrl, createdAt, updatedAt)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            'usr-clarice-admin',
            'Clarice Dalla Costa',
            'clarice@salaoessencial.com',
            defaultHash,
            'admin',
            'https://images.unsplash.com/photo-1544005313-94ddf0286df2?auto=format&fit=crop&w=300&q=80',
            now,
            now
          ).run();
        }

        const user = await env.DB.prepare('SELECT * FROM users WHERE LOWER(email) = ?').bind(email).first<any>();
        if (!user) {
          return jsonResponse({ success: false, error: 'Usuário não encontrado' }, 404);
        }

        const currentHash = await hashPassword(currentPassword);
        if (user.passwordHash !== currentHash) {
          return jsonResponse({ success: false, error: 'Senha atual incorreta' }, 401);
        }

        const newHash = await hashPassword(newPassword);
        const now = new Date().toISOString();

        await env.DB.prepare('UPDATE users SET passwordHash = ?, updatedAt = ? WHERE id = ?')
          .bind(newHash, now, user.id)
          .run();

        return jsonResponse({ success: true, message: 'Senha atualizada com sucesso no banco em nuvem!' });
      }

      // -------------------------------------------------------------
      // AUTENTICAÇÃO: GET /api/auth/me
      // -------------------------------------------------------------
      if (url.pathname === '/api/auth/me' && request.method === 'GET') {
        const user = await env.DB.prepare('SELECT id, name, email, role, avatarUrl, createdAt FROM users LIMIT 1').first<any>();
        if (!user) {
          return jsonResponse({ success: false, error: 'Nenhum usuário cadastrado' }, 404);
        }
        return jsonResponse({ success: true, user });
      }
      // -------------------------------------------------------------
      // GET /api/sync — Carga completa (sem since) ou incremental (?since=<cursor>) com ETag/304
      // -------------------------------------------------------------
      if (url.pathname === '/api/sync' && request.method === 'GET') {
        const sinceParam = url.searchParams.get('since');
        const cursor = decodeCursor(sinceParam);

        // Consulta O(1) via índice (updated_at, id) para calcular ETag e últimos bookmarks
        const maxRow = await env.DB.prepare(`
          SELECT
            (SELECT COALESCE(MAX(updated_at), 0) FROM clients) AS cTs,
            (SELECT COALESCE(MAX(updated_at), 0) FROM appointments) AS aTs,
            (SELECT COALESCE(MAX(updated_at), 0) FROM products) AS pTs,
            (SELECT COALESCE(MAX(updated_at), 0) FROM settings) AS sTs
        `).first<{ cTs: number; aTs: number; pTs: number; sTs: number }>();

        const cTs = Number(maxRow?.cTs || 0);
        const aTs = Number(maxRow?.aTs || 0);
        const pTs = Number(maxRow?.pTs || 0);
        const sTs = Number(maxRow?.sTs || 0);
        const sinceKey = cursor ? fnv1aHash(sinceParam!) : 'full';
        const etag = `W/"sync-${cTs}.${aTs}.${pTs}.${sTs}-${sinceKey}"`;

        if (request.headers.get('If-None-Match') === etag) {
          return new Response(null, {
            status: 304,
            headers: {
              ETag: etag,
              ...NO_CACHE_HEADERS,
              ...CORS_HEADERS,
            },
          });
        }

        if (cursor) {
          // Modo incremental: apenas linhas alteradas/excluídas após o cursor de cada tabela
          const [clientsRes, aptsRes, prodsRes, settingsRes] = await Promise.all([
            env.DB.prepare(
              'SELECT * FROM clients WHERE (updated_at > ? OR (updated_at = ? AND id > ?)) ORDER BY updated_at ASC, id ASC'
            )
              .bind(cursor.c.ts, cursor.c.ts, cursor.c.id)
              .all(),
            env.DB.prepare(
              'SELECT * FROM appointments WHERE (updated_at > ? OR (updated_at = ? AND id > ?)) ORDER BY updated_at ASC, id ASC'
            )
              .bind(cursor.a.ts, cursor.a.ts, cursor.a.id)
              .all(),
            env.DB.prepare(
              'SELECT * FROM products WHERE (updated_at > ? OR (updated_at = ? AND id > ?)) ORDER BY updated_at ASC, id ASC'
            )
              .bind(cursor.p.ts, cursor.p.ts, cursor.p.id)
              .all(),
            env.DB.prepare(
              'SELECT * FROM settings WHERE (updated_at > ? OR (updated_at = ? AND id > ?)) ORDER BY updated_at ASC, id ASC'
            )
              .bind(cursor.s.ts, cursor.s.ts, cursor.s.id)
              .all(),
          ]);

          const clientRows = clientsRes.results || [];
          const aptRows = aptsRes.results || [];
          const prodRows = prodsRes.results || [];
          const settingRows = settingsRes.results || [];

          const clients: any[] = [];
          const deletedClientIds: string[] = [];
          for (const row of clientRows as any[]) {
            if (row.deleted_at != null) deletedClientIds.push(row.id);
            else clients.push(formatClientRow(row));
          }

          const appointments: any[] = [];
          const deletedAppointmentIds: string[] = [];
          for (const row of aptRows as any[]) {
            if (row.deleted_at != null) deletedAppointmentIds.push(row.id);
            else appointments.push(formatAppointmentRow(row));
          }

          const products: any[] = [];
          const deletedProductIds: string[] = [];
          for (const row of prodRows as any[]) {
            if (row.deleted_at != null) deletedProductIds.push(row.id);
            else products.push(formatProductRow(row));
          }

          let settings: unknown = undefined;
          const mainSetting = (settingRows as any[]).find((r) => r.id === 'main' && r.deleted_at == null);
          if (mainSetting?.data) {
            try {
              settings = JSON.parse(mainSetting.data);
            } catch {
              settings = undefined;
            }
          }

          const nextCursor = encodeCursor({
            v: 1,
            c: nextTableCursor(cursor.c, clientRows),
            a: nextTableCursor(cursor.a, aptRows),
            p: nextTableCursor(cursor.p, prodRows),
            s: nextTableCursor(cursor.s, settingRows),
          });

          return jsonResponse(
            {
              success: true,
              incremental: true,
              cursor: nextCursor,
              data: {
                clients,
                appointments,
                products,
                ...(settings !== undefined ? { settings } : {}),
                deletedIds: {
                  clients: deletedClientIds,
                  appointments: deletedAppointmentIds,
                  products: deletedProductIds,
                },
              },
              timestamp: new Date().toISOString(),
            },
            200,
            { ETag: etag }
          );
        }

        // Modo completo (primeira carga ou cliente antigo sem ?since=)
        const [clientsRes, aptsRes, prodsRes, settingsRes, cTail, aTail, pTail, sTail] = await Promise.all([
          env.DB.prepare('SELECT * FROM clients WHERE deleted_at IS NULL ORDER BY updatedAt DESC').all(),
          env.DB.prepare('SELECT * FROM appointments WHERE deleted_at IS NULL ORDER BY date DESC, createdAt DESC').all(),
          env.DB.prepare('SELECT * FROM products WHERE deleted_at IS NULL ORDER BY name ASC').all(),
          env.DB.prepare('SELECT * FROM settings WHERE id = ? AND deleted_at IS NULL').bind('main').first<{ id: string; data: string; updatedAt: string }>(),
          env.DB.prepare('SELECT updated_at AS ts, id FROM clients ORDER BY updated_at DESC, id DESC LIMIT 1').first<TableCursor>(),
          env.DB.prepare('SELECT updated_at AS ts, id FROM appointments ORDER BY updated_at DESC, id DESC LIMIT 1').first<TableCursor>(),
          env.DB.prepare('SELECT updated_at AS ts, id FROM products ORDER BY updated_at DESC, id DESC LIMIT 1').first<TableCursor>(),
          env.DB.prepare('SELECT updated_at AS ts, id FROM settings ORDER BY updated_at DESC, id DESC LIMIT 1').first<TableCursor>(),
        ]);

        const clients = (clientsRes.results || []).map(formatClientRow);
        const appointments = (aptsRes.results || []).map(formatAppointmentRow);
        const products = (prodsRes.results || []).map(formatProductRow);

        let settings = null;
        if (settingsRes?.data) {
          try {
            settings = JSON.parse(settingsRes.data);
          } catch {
            settings = null;
          }
        }

        const initialCursor = encodeCursor({
          v: 1,
          c: cTail ? { ts: Number(cTail.ts), id: String(cTail.id) } : EMPTY_TABLE_CURSOR,
          a: aTail ? { ts: Number(aTail.ts), id: String(aTail.id) } : EMPTY_TABLE_CURSOR,
          p: pTail ? { ts: Number(pTail.ts), id: String(pTail.id) } : EMPTY_TABLE_CURSOR,
          s: sTail ? { ts: Number(sTail.ts), id: String(sTail.id) } : EMPTY_TABLE_CURSOR,
        });

        return jsonResponse(
          {
            success: true,
            incremental: false,
            cursor: initialCursor,
            data: {
              clients,
              appointments,
              products,
              settings,
            },
            timestamp: new Date().toISOString(),
          },
          200,
          { ETag: etag }
        );
      }

      // -------------------------------------------------------------
      // POST /api/sync/batch — Sincroniza em lote (para initial upload)
      // -------------------------------------------------------------
      if (url.pathname === '/api/sync/batch' && request.method === 'POST') {
        const body: any = await request.json();
        const statements: any[] = [];

        if (Array.isArray(body.clients)) {
          for (const c of body.clients) {
            statements.push(
              env.DB.prepare(`
                INSERT INTO clients (id, name, phone, whatsapp, birthDate, email, instagram, notes, avatarUrl, status, isDemo, createdAt, updatedAt, updated_at, deleted_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch(), NULL)
                ON CONFLICT(id) DO UPDATE SET
                  name = excluded.name,
                  phone = excluded.phone,
                  whatsapp = excluded.whatsapp,
                  birthDate = excluded.birthDate,
                  email = excluded.email,
                  instagram = excluded.instagram,
                  notes = excluded.notes,
                  avatarUrl = excluded.avatarUrl,
                  status = excluded.status,
                  isDemo = excluded.isDemo,
                  updatedAt = excluded.updatedAt,
                  updated_at = unixepoch(),
                  deleted_at = NULL
              `).bind(
                c.id,
                c.name,
                c.phone,
                c.whatsapp || c.phone,
                c.birthDate || null,
                c.email || null,
                c.instagram || null,
                c.notes || null,
                c.avatarUrl || null,
                c.status || 'active',
                c.isDemo ? 1 : 0,
                c.createdAt,
                c.updatedAt
              )
            );
          }
        }

        if (Array.isArray(body.appointments)) {
          for (const a of body.appointments) {
            statements.push(
              env.DB.prepare(`
                INSERT INTO appointments (id, clientId, clientName, date, professional, procedureType, customProcedureName, description, generalNotes, hasColorInfo, colorFormula, photoUrls, isDemo, createdAt, updatedAt, updated_at, deleted_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch(), NULL)
                ON CONFLICT(id) DO UPDATE SET
                  clientId = excluded.clientId,
                  clientName = excluded.clientName,
                  date = excluded.date,
                  professional = excluded.professional,
                  procedureType = excluded.procedureType,
                  customProcedureName = excluded.customProcedureName,
                  description = excluded.description,
                  generalNotes = excluded.generalNotes,
                  hasColorInfo = excluded.hasColorInfo,
                  colorFormula = excluded.colorFormula,
                  photoUrls = excluded.photoUrls,
                  isDemo = excluded.isDemo,
                  updatedAt = excluded.updatedAt,
                  updated_at = unixepoch(),
                  deleted_at = NULL
              `).bind(
                a.id,
                a.clientId,
                a.clientName,
                a.date,
                a.professional,
                a.procedureType,
                a.customProcedureName || null,
                a.description,
                a.generalNotes || null,
                a.hasColorInfo ? 1 : 0,
                a.colorFormula ? JSON.stringify(a.colorFormula) : null,
                (a.beforePhotoUrl || a.afterPhotoUrl || a.photoUrls)
                  ? JSON.stringify({
                      before: a.beforePhotoUrl || null,
                      after: a.afterPhotoUrl || null,
                      urls: a.photoUrls || [],
                    })
                  : null,
                a.isDemo ? 1 : 0,
                a.createdAt,
                a.updatedAt || a.createdAt
              )
            );
          }
        }

        if (Array.isArray(body.products)) {
          for (const p of body.products) {
            statements.push(
              env.DB.prepare(`
                INSERT INTO products (id, name, brand, line, category, shadeNumber, unit, notes, imageUrl, isDemo, createdAt, updatedAt, updated_at, deleted_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch(), NULL)
                ON CONFLICT(id) DO UPDATE SET
                  name = excluded.name,
                  brand = excluded.brand,
                  line = excluded.line,
                  category = excluded.category,
                  shadeNumber = excluded.shadeNumber,
                  unit = excluded.unit,
                  notes = excluded.notes,
                  imageUrl = excluded.imageUrl,
                  isDemo = excluded.isDemo,
                  updatedAt = excluded.updatedAt,
                  updated_at = unixepoch(),
                  deleted_at = NULL
              `).bind(
                p.id,
                p.name,
                p.brand,
                p.line || null,
                p.category,
                p.shadeNumber || null,
                p.unit || 'tubo 60g',
                p.notes || null,
                p.imageUrl || null,
                p.isDemo ? 1 : 0,
                p.createdAt,
                p.updatedAt || p.createdAt
              )
            );
          }
        }

        if (body.settings) {
          const now = new Date().toISOString();
          statements.push(
            env.DB.prepare(`
              INSERT INTO settings (id, data, updatedAt, updated_at, deleted_at)
              VALUES ('main', ?, ?, unixepoch(), NULL)
              ON CONFLICT(id) DO UPDATE SET
                data = excluded.data,
                updatedAt = excluded.updatedAt,
                updated_at = unixepoch(),
                deleted_at = NULL
            `).bind(JSON.stringify(body.settings), now)
          );
        }

        if (statements.length > 0) {
          await env.DB.batch(statements);
        }

        return jsonResponse({ success: true, count: statements.length });
      }

      // -------------------------------------------------------------
      // CLIENTES CRUD
      // -------------------------------------------------------------
      if (url.pathname === '/api/clients' && request.method === 'POST') {
        const c: any = await request.json();
        const now = new Date().toISOString();
        const id = c.id || `cli-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
        const createdAt = c.createdAt || now;
        const updatedAt = now;

        await env.DB.prepare(`
          INSERT INTO clients (id, name, phone, whatsapp, birthDate, email, instagram, notes, avatarUrl, status, isDemo, createdAt, updatedAt, updated_at, deleted_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch(), NULL)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            phone = excluded.phone,
            whatsapp = excluded.whatsapp,
            birthDate = excluded.birthDate,
            email = excluded.email,
            instagram = excluded.instagram,
            notes = excluded.notes,
            avatarUrl = excluded.avatarUrl,
            status = excluded.status,
            updatedAt = excluded.updatedAt,
            updated_at = unixepoch(),
            deleted_at = NULL
        `).bind(
          id,
          c.name,
          c.phone,
          c.whatsapp || c.phone,
          c.birthDate || null,
          c.email || null,
          c.instagram || null,
          c.notes || null,
          c.avatarUrl || null,
          c.status || 'active',
          c.isDemo ? 1 : 0,
          createdAt,
          updatedAt
        ).run();

        return jsonResponse({ success: true, client: { ...c, id, createdAt, updatedAt } });
      }

      if (url.pathname.startsWith('/api/clients/') && request.method === 'DELETE') {
        const id = url.pathname.replace('/api/clients/', '');
        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare(
            'UPDATE clients SET deleted_at = unixepoch(), updated_at = unixepoch(), updatedAt = ? WHERE id = ?'
          ).bind(now, id),
          env.DB.prepare(
            'UPDATE appointments SET deleted_at = unixepoch(), updated_at = unixepoch(), updatedAt = ? WHERE clientId = ? AND deleted_at IS NULL'
          ).bind(now, id),
        ]);
        return jsonResponse({ success: true, id });
      }

      // -------------------------------------------------------------
      // ATENDIMENTOS CRUD
      // -------------------------------------------------------------
      if (url.pathname === '/api/appointments' && request.method === 'POST') {
        const a: any = await request.json();
        const now = new Date().toISOString();
        const id = a.id || `apt-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
        const createdAt = a.createdAt || now;
        const updatedAt = now;

        await env.DB.prepare(`
          INSERT INTO appointments (id, clientId, clientName, date, professional, procedureType, customProcedureName, description, generalNotes, hasColorInfo, colorFormula, photoUrls, isDemo, createdAt, updatedAt, updated_at, deleted_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch(), NULL)
          ON CONFLICT(id) DO UPDATE SET
            clientId = excluded.clientId,
            clientName = excluded.clientName,
            date = excluded.date,
            professional = excluded.professional,
            procedureType = excluded.procedureType,
            customProcedureName = excluded.customProcedureName,
            description = excluded.description,
            generalNotes = excluded.generalNotes,
            hasColorInfo = excluded.hasColorInfo,
            colorFormula = excluded.colorFormula,
            photoUrls = excluded.photoUrls,
            updatedAt = excluded.updatedAt,
            updated_at = unixepoch(),
            deleted_at = NULL
        `).bind(
          id,
          a.clientId,
          a.clientName,
          a.date,
          a.professional,
          a.procedureType,
          a.customProcedureName || null,
          a.description,
          a.generalNotes || null,
          a.hasColorInfo ? 1 : 0,
          a.colorFormula ? JSON.stringify(a.colorFormula) : null,
          (a.beforePhotoUrl || a.afterPhotoUrl || a.photoUrls)
            ? JSON.stringify({
                before: a.beforePhotoUrl || null,
                after: a.afterPhotoUrl || null,
                urls: a.photoUrls || [],
              })
            : null,
          a.isDemo ? 1 : 0,
          createdAt,
          updatedAt
        ).run();

        return jsonResponse({ success: true, appointment: { ...a, id, createdAt, updatedAt } });
      }

      if (url.pathname.startsWith('/api/appointments/') && request.method === 'DELETE') {
        const id = url.pathname.replace('/api/appointments/', '');
        const now = new Date().toISOString();
        await env.DB.prepare(
          'UPDATE appointments SET deleted_at = unixepoch(), updated_at = unixepoch(), updatedAt = ? WHERE id = ?'
        ).bind(now, id).run();
        return jsonResponse({ success: true, id });
      }

      // -------------------------------------------------------------
      // PRODUTOS CRUD
      // -------------------------------------------------------------
      if (url.pathname === '/api/products' && request.method === 'POST') {
        const p: any = await request.json();
        const now = new Date().toISOString();
        const id = p.id || `prod-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
        const createdAt = p.createdAt || now;
        const updatedAt = now;

        await env.DB.prepare(`
          INSERT INTO products (id, name, brand, line, category, shadeNumber, unit, notes, imageUrl, isDemo, createdAt, updatedAt, updated_at, deleted_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch(), NULL)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            brand = excluded.brand,
            line = excluded.line,
            category = excluded.category,
            shadeNumber = excluded.shadeNumber,
            unit = excluded.unit,
            notes = excluded.notes,
            imageUrl = excluded.imageUrl,
            updatedAt = excluded.updatedAt,
            updated_at = unixepoch(),
            deleted_at = NULL
        `).bind(
          id,
          p.name,
          p.brand,
          p.line || null,
          p.category,
          p.shadeNumber || null,
          p.unit || 'tubo 60g',
          p.notes || null,
          p.imageUrl || null,
          p.isDemo ? 1 : 0,
          createdAt,
          updatedAt
        ).run();

        return jsonResponse({ success: true, product: { ...p, id, createdAt, updatedAt } });
      }

      if (url.pathname.startsWith('/api/products/') && request.method === 'DELETE') {
        const id = url.pathname.replace('/api/products/', '');
        const now = new Date().toISOString();
        await env.DB.prepare(
          'UPDATE products SET deleted_at = unixepoch(), updated_at = unixepoch(), updatedAt = ? WHERE id = ?'
        ).bind(now, id).run();
        return jsonResponse({ success: true, id });
      }

      // -------------------------------------------------------------
      // SETTINGS
      // -------------------------------------------------------------
      if (url.pathname === '/api/settings' && request.method === 'POST') {
        const s: any = await request.json();
        const now = new Date().toISOString();
        await env.DB.prepare(`
          INSERT INTO settings (id, data, updatedAt, updated_at, deleted_at)
          VALUES ('main', ?, ?, unixepoch(), NULL)
          ON CONFLICT(id) DO UPDATE SET
            data = excluded.data,
            updatedAt = excluded.updatedAt,
            updated_at = unixepoch(),
            deleted_at = NULL
        `).bind(JSON.stringify(s), now).run();

        return jsonResponse({ success: true, settings: s });
      }

      // -------------------------------------------------------------
      // DEMO MANAGEMENT
      // -------------------------------------------------------------
      if (url.pathname === '/api/demo/clear' && request.method === 'POST') {
        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE clients SET deleted_at = unixepoch(), updated_at = unixepoch(), updatedAt = ? WHERE isDemo = 1 AND deleted_at IS NULL').bind(now),
          env.DB.prepare('UPDATE appointments SET deleted_at = unixepoch(), updated_at = unixepoch(), updatedAt = ? WHERE isDemo = 1 AND deleted_at IS NULL').bind(now),
          env.DB.prepare('UPDATE products SET deleted_at = unixepoch(), updated_at = unixepoch(), updatedAt = ? WHERE isDemo = 1 AND deleted_at IS NULL').bind(now),
        ]);
        return jsonResponse({ success: true, message: 'Dados demonstrativos removidos do banco Cloudflare D1.' });
      }

      return errorResponse('Endpoint não encontrado', 404);
    } catch (err: any) {
      console.error('Erro na API D1:', err);
      return errorResponse(err?.message || 'Erro interno no servidor', 500);
    }
  },
};
