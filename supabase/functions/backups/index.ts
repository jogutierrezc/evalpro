// Edge Function: copias de seguridad de EvalPro (base de datos + storage). Solo el rol «sistemas» y el cron mensual.
//
// Acciones (POST JSON, campo "action"), con la sesión (JWT) de una persona con rol «sistemas»:
//   list      -> copias registradas, próxima copia automática y política de retención
//   cancel    -> detiene una copia colgada
//   create    -> inicia una copia manual (responde cuando la copia termina; el portal no espera y consulta el avance con list)
//   download  { id } -> URL firmadas (15 min) de las partes del .zip, con tamaño y huella SHA-256
// Programada: { action: "cron" } con la cabecera x-cron-secret = BACKUP_CRON_SECRET (la dispara pg_cron, ver
//   supabase/programar-backup-mensual.sql). Es idempotente: si ya hay copia mensual este mes, no hace nada.
//
// Contenido del .zip:
//   LEEME.txt, manifest.json
//   db/<esquema>.<tabla>.sql   INSERT … jsonb_populate_recordset (restaurables en el SQL Editor), esquemas public, auth y storage
//   db/_secuencias.sql         valores de las secuencias
//   storage/_buckets.json      definición de los buckets
//   storage/<bucket>/<ruta>    cada archivo de storage (el bucket «backups» no se copia a sí mismo)
// El esquema (DDL, políticas y funciones) sale de supabase/migrations.
//
// El .zip se guarda en el bucket privado «backups», partido en trozos de 5 MB (el servicio de storage limita el tamaño por
// objeto; por defecto 50 MB). Se conservan las 12 últimas copias de cada tipo.
//
// Variables: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY y SUPABASE_DB_URL (automáticas), BACKUP_CRON_SECRET (la define quien
// programa el cron), PUBLIC_FUNCTIONS_URL (https://planeacion.udes.edu.co/3), BACKUP_MAX_BYTES (tope de archivos de storage,
// 500 MB por defecto: el .zip se arma en memoria).
// Despliegue: CONTENEDOR=supabase-edge-functions-igzwb7zrr2rv7r9etq0hah43 bash supabase/subir-funcion.sh backups

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createHash } from 'node:crypto';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7';
import postgres from 'npm:postgres@3.4.4';
import { Zip, ZipDeflate, ZipPassThrough, strToU8 } from 'npm:fflate@0.8.2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const env = (k: string) => (Deno.env.get(k) ?? '').trim();
const admin = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
const PUBLIC_FN = (env('PUBLIC_FUNCTIONS_URL') || 'https://planeacion.udes.edu.co/3').replace(/\/+$/, '');
/** Las URL firmadas salen con el host interno (supabase-kong:8000); se reescriben al origen público. */
const publicStorageUrl = (u?: string | null) => { if (!u) return null; const i = u.indexOf('/storage/v1/'); return i < 0 ? u : PUBLIC_FN + u.slice(i); };

const BUCKET = 'backups';
// Parte pequeña: subir un objeto copia el buffer varias veces en memoria (Blob/FormData) y el runtime limita ~150 MB.
const PART_BYTES = 5 * 1024 * 1024;
const KEEP = 12;
const STALE_MS = 3 * 60 * 1000; // sin latido (cada 15 s) durante 3 min = la función murió
const MAX_STORAGE_BYTES = Number(env('BACKUP_MAX_BYTES')) || 500 * 1024 * 1024;
const COMPRESS = env('BACKUP_COMPRIMIR') === '1';
const ROWS_PER_INSERT = 100;
/** Tope de texto por INSERT: tablas con filas enormes (cuerpos de correo, adjuntos) no deben generar un solo lote de decenas de MB. */
const MAX_INSERT_CHARS = 1_000_000;
/** Tablas a omitir (schema.tabla separadas por coma) si alguna no cabe: BACKUP_EXCLUDE_TABLES. */
const EXCLUDE = new Set(env('BACKUP_EXCLUDE_TABLES').split(',').map((x) => x.trim()).filter(Boolean));
/** Ya comprimidos: se guardan tal cual en el .zip. */
const STORED = /\.(pdf|png|jpe?g|webp|gif|zip|docx|xlsx|pptx|mp4|mov)$/i;
/** Tablas de auth y storage que vale la pena conservar (sesiones y tokens son efímeros). */
const EXTRA_TABLES: [string, string][] = [['auth', 'users'], ['auth', 'identities'], ['storage', 'buckets'], ['storage', 'objects']];

const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
const pad = (n: number, w = 2) => String(n).padStart(w, '0');
const bogota = (d = new Date()) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d).map((x) => [x.type, x.value]));
  return { y: p.year, m: p.month, d: p.day, h: p.hour === '24' ? '00' : p.hour, min: p.minute };
};

/* ---------- acceso ---------- */

async function requireSistemas(req: Request): Promise<string> {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!token) throw new HttpError(401, 'Inicia sesión para continuar.');
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data.user) throw new HttpError(401, 'Tu sesión expiró. Vuelve a iniciar sesión.');
  const { data: me } = await admin.from('users').select('role').eq('id', data.user.id).maybeSingle();
  if (String(me?.role ?? '').toLowerCase() !== 'sistemas') throw new HttpError(403, 'Solo el rol Sistemas puede gestionar las copias de seguridad.');
  return data.user.id;
}

function sameSecret(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const logEvent = (backup_id: string | null, accion: string, actor: string | null, detalle: Record<string, unknown> = {}) =>
  admin.from('system_backup_log').insert({ backup_id, accion, actor, detalle }).then(() => {}, () => {});

/* ---------- empaquetado ---------- */

/**
 * Arma el .zip y lo va guardando en el bucket por partes mientras se genera, para que la memoria no crezca con el tamaño de la
 * copia (el runtime de funciones autoalojado limita la memoria a ~150 MB). Hay que llamar a drain() tras cada escritura grande.
 */
class ZipOut {
  private queue: Uint8Array[] = [];
  private queued = 0;
  private zip: Zip;
  readonly sha = createHash('sha256');
  size = 0;
  parts = 0;
  readonly uploaded: string[] = [];
  constructor(private prefix: string) {
    this.zip = new Zip((err, data) => {
      if (err) throw err;
      this.queue.push(data);
      this.queued += data.length;
      this.size += data.length;
    });
  }
  text(name: string, content: string) {
    const f = new ZipDeflate(name, { level: 1 });
    this.zip.add(f);
    f.push(strToU8(content), true);
  }
  /** Abre un archivo para escribirlo por trozos: llamar a push() y terminar con end(). */
  open(name: string, stored = false) {
    // Sin comprimir por defecto: el runtime corta el worker por tiempo de CPU y la compresión era lo más caro. BACKUP_COMPRIMIR=1 la activa.
    const f = stored || !COMPRESS ? new ZipPassThrough(name) : new ZipDeflate(name, { level: 1 });
    this.zip.add(f);
    return { push: (b: Uint8Array) => f.push(b, false), end: () => f.push(new Uint8Array(0), true) };
  }
  file(name: string, bytes: Uint8Array) {
    const f = this.open(name, STORED.test(name));
    f.push(bytes);
    f.end();
  }
  finish() { this.zip.end(); }
  /** Sube las partes completas que haya acumuladas (todas, con final = true). */
  async drain(final = false) {
    while (this.queued >= PART_BYTES || (final && this.queued > 0)) {
      const len = Math.min(PART_BYTES, this.queued);
      const buf = new Uint8Array(len);
      let off = 0;
      while (off < len) {
        const c = this.queue[0];
        const take = Math.min(c.length, len - off);
        buf.set(c.subarray(0, take), off);
        off += take;
        if (take === c.length) this.queue.shift(); else this.queue[0] = c.subarray(take);
      }
      this.queued -= len;
      this.sha.update(buf);
      const n = this.parts + 1;
      const path = `${this.prefix}.part${pad(n, 3)}`;
      let lastErr = '';
      let ok = false;
      for (let intento = 0; intento < 3 && !ok; intento++) {
        const { error } = await admin.storage.from(BUCKET).upload(path, buf, { contentType: 'application/octet-stream', upsert: true });
        if (error) lastErr = error.message; else ok = true;
      }
      if (!ok) throw new Error(`No se pudo guardar la parte ${n}: ${lastErr}`);
      this.parts = n;
      this.uploaded.push(path);
    }
  }
}

/* ---------- copia ---------- */

interface Progress { fase: string; tablas_total?: number; tablas_hechas?: number; filas?: number; archivos_total?: number; archivos_hechos?: number; actual?: string; latido?: number }

async function setProgress(id: string, p: Progress) {
  await admin.from('system_backups').update({ progreso: p }).eq('id', id);
}

async function dumpTable(sql: ReturnType<typeof postgres>, zip: ZipOut, schema: string, table: string, onRows?: (n: number) => Promise<void>): Promise<number> {
  const cols = await sql<{ column_name: string }[]>`
    select column_name from information_schema.columns
    where table_schema = ${schema} and table_name = ${table} and is_generated = 'NEVER' order by ordinal_position`;
  if (!cols.length) return 0;
  const colList = cols.map((c) => q(c.column_name)).join(', ');
  const full = `${q(schema)}.${q(table)}`;
  const out = zip.open(`db/${schema}.${table}.sql`);
  const enc = (s: string) => out.push(strToU8(s));
  enc(`-- ${schema}.${table}. Restaurar con session_replication_role = replica para no depender del orden de las llaves foráneas.\nset session_replication_role = replica;\n`);
  let total = 0;
  const emit = (batch: string[]) => {
    const body = `[${batch.join(',')}]`;
    let tag = 'bk';
    while (body.includes(`$${tag}$`)) tag += 'x';
    enc(`insert into ${full} (${colList}) overriding system value select ${colList} from jsonb_populate_recordset(null::${full}, $${tag}$${body}$${tag}$::jsonb) on conflict do nothing;\n`);
  };
  await sql.unsafe(`select to_jsonb(t)::text as j from ${full} t`).cursor(ROWS_PER_INSERT, async (rows: { j: string }[]) => {
    let batch: string[] = [];
    let chars = 0;
    for (const r of rows) {
      if (batch.length && chars + r.j.length > MAX_INSERT_CHARS) { emit(batch); batch = []; chars = 0; }
      batch.push(r.j); chars += r.j.length;
    }
    if (batch.length) emit(batch);
    total += rows.length;
    await zip.drain();
    if (onRows) await onRows(total);
    await new Promise((r) => setTimeout(r, 0)); // cede el turno: latido y E/S no se quedan esperando a la compresión
  });
  out.end();
  return total;
}

async function runBackup(id: string, tipo: string) {
  const dbUrl = env('SUPABASE_DB_URL');
  if (!dbUrl) throw new Error('Falta SUPABASE_DB_URL en la función.');
  const started = Date.now();
  const sql = postgres(dbUrl, { max: 1, prepare: false, onnotice: () => {} });
  const when = bogota();
  const prefix = `${when.y}/${when.m}/evalpro-${when.y}-${when.m}-${when.d}-${when.h}${when.min}-${id.slice(0, 8)}.zip`;
  const zip = new ZipOut(prefix);
  let lastWrite = 0;
  let last: Progress = { fase: 'iniciando' };
  const progress = async (p: Progress, force = false) => {
    last = p;
    if (!force && Date.now() - lastWrite < 1500) return;
    lastWrite = Date.now();
    await setProgress(id, { ...p, latido: Date.now() });
  };
  // Latido: si la función muere (memoria o tiempo), el latido se detiene y la copia se declara interrumpida en pocos minutos.
  const heartbeat = setInterval(() => { setProgress(id, { ...last, latido: Date.now() }).catch(() => {}); }, 15000);

  try {
    /* 1. Base de datos */
    const pub = await sql<{ table_name: string }[]>`
      select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name`;
    const tables: [string, string][] = [...pub.map((t) => ['public', t.table_name] as [string, string]), ...EXTRA_TABLES];
    const manifestTables: Record<string, number> = {};
    let rows = 0;
    for (let i = 0; i < tables.length; i++) {
      const [s, t] = tables[i];
      if (EXCLUDE.has(`${s}.${t}`)) { manifestTables[`${s}.${t}`] = 0; continue; }
      await progress({ fase: 'base_de_datos', tablas_total: tables.length, tablas_hechas: i, filas: rows, actual: `${s}.${t}` }, true);
      const base = rows;
      const n = await dumpTable(sql, zip, s, t, (k) => progress({ fase: 'base_de_datos', tablas_total: tables.length, tablas_hechas: i, filas: base + k, actual: `${s}.${t}` }));
      manifestTables[`${s}.${t}`] = n;
      rows += n;
    }
    const seqs = await sql<{ schemaname: string; sequencename: string; last_value: string }[]>`
      select schemaname, sequencename, last_value::text from pg_sequences where schemaname in ('public', 'auth') and last_value is not null`;
    zip.text('db/_secuencias.sql', seqs.map((x) => `select setval('${q(x.schemaname)}.${q(x.sequencename)}', ${x.last_value}, true);`).join('\n') + '\n');
    await zip.drain();

    /* 2. Storage */
    const objs = await sql<{ bucket_id: string; name: string; size: string }[]>`
      select bucket_id, name, coalesce((metadata->>'size')::bigint, 0)::text as size from storage.objects
      where bucket_id <> ${BUCKET} and name not like '%.emptyFolderPlaceholder' order by bucket_id, name`;
    const bucketsDef = await sql`select * from storage.buckets where id <> ${BUCKET} order by id`;
    const storageBytes = objs.reduce((a, o) => a + Number(o.size), 0);
    if (storageBytes > MAX_STORAGE_BYTES) {
      throw new Error(`Los archivos de storage suman ${(storageBytes / 1048576).toFixed(0)} MB y superan el tope de ${(MAX_STORAGE_BYTES / 1048576).toFixed(0)} MB (BACKUP_MAX_BYTES). Hay que subir el tope o copiar el storage por otra vía.`);
    }
    zip.text('storage/_buckets.json', JSON.stringify(bucketsDef, null, 2));
    for (let i = 0; i < objs.length; i++) {
      const o = objs[i];
      await progress({ fase: 'archivos', tablas_total: tables.length, tablas_hechas: tables.length, filas: rows, archivos_total: objs.length, archivos_hechos: i, actual: `${o.bucket_id}/${o.name}` });
      let bytes: Uint8Array | null = null;
      let lastErr = '';
      for (let intento = 0; intento < 3 && !bytes; intento++) {
        const { data, error } = await admin.storage.from(o.bucket_id).download(o.name);
        if (data) bytes = new Uint8Array(await data.arrayBuffer());
        else lastErr = error?.message ?? 'sin datos';
      }
      if (!bytes) throw new Error(`No se pudo leer ${o.bucket_id}/${o.name}: ${lastErr}`);
      zip.file(`storage/${o.bucket_id}/${o.name}`, bytes);
      bytes = null;
      await zip.drain();
    }

    /* 3. Manifiesto y cierre del .zip */
    const finishedAt = new Date().toISOString();
    zip.text('manifest.json', JSON.stringify({
      sistema: 'EvalPro / Aluna Eval', copia: id, tipo: tipo, generada_en: finishedAt, zona_horaria: 'America/Bogota',
      tablas: manifestTables, filas: rows, archivos_storage: objs.length, bytes_storage: storageBytes,
      buckets: bucketsDef.map((b: { id: string }) => b.id),
    }, null, 2));
    zip.text('LEEME.txt', [
      'Copia de seguridad de EvalPro (Universidad de Santander).',
      '',
      'Base de datos: carpeta db/. Cada archivo .sql restaura una tabla (INSERT … jsonb_populate_recordset, ON CONFLICT DO NOTHING).',
      'Antes, cree el esquema con supabase/migrations. Luego ejecute los archivos en el SQL Editor de la instancia de destino:',
      'primero auth.*, después public.* y storage.buckets / storage.objects, y al final db/_secuencias.sql.',
      'Cada archivo activa session_replication_role = replica, así que el orden entre tablas no importa.',
      '',
      'Storage: carpeta storage/<bucket>/<ruta>. Vuelva a subir cada archivo con la misma ruta al bucket del mismo nombre',
      '(storage/_buckets.json trae la definición de los buckets).',
      '',
      'Esta copia contiene datos personales y los hashes de contraseñas de auth.users: guárdela cifrada y con acceso restringido.',
    ].join('\n'));
    zip.finish();

    /* 4. Últimas partes y huella del .zip completo */
    await progress({ fase: 'guardando', tablas_total: tables.length, tablas_hechas: tables.length, filas: rows, archivos_total: objs.length, archivos_hechos: objs.length }, true);
    await zip.drain(true);
    const n = zip.parts;
    const total = zip.size;

    await admin.from('system_backups').update({
      estado: 'ok', terminado_en: finishedAt, archivo: prefix, partes: n, bytes: total, sha256: zip.sha.digest('hex'),
      tablas: tables.length, filas: rows, archivos: objs.length, bytes_archivos: storageBytes,
      progreso: { fase: 'listo', segundos: Math.round((Date.now() - started) / 1000) }, error: null,
    }).eq('id', id);
    await retention(tipo);
  } catch (e) {
    console.error('[backups] fallo', e);
    if (zip.uploaded.length) await admin.storage.from(BUCKET).remove(zip.uploaded).catch(() => {});
    await admin.from('system_backups').update({
      estado: 'error', terminado_en: new Date().toISOString(), error: String((e as Error)?.message ?? e).slice(0, 600),
    }).eq('id', id);
  } finally {
    clearInterval(heartbeat);
    await sql.end({ timeout: 5 }).catch(() => {});
  }
}

/** Conserva las KEEP últimas copias correctas de cada tipo y borra el resto (filas y archivos). */
async function retention(tipo: string) {
  const { data } = await admin.from('system_backups').select('id, archivo, partes').eq('tipo', tipo).eq('estado', 'ok')
    .order('iniciado_en', { ascending: false }).range(KEEP, KEEP + 200);
  for (const b of data ?? []) {
    const paths = Array.from({ length: b.partes }, (_, i) => `${b.archivo}.part${pad(i + 1, 3)}`);
    if (paths.length) await admin.storage.from(BUCKET).remove(paths).catch(() => {});
    await admin.from('system_backups').delete().eq('id', b.id);
    await logEvent(null, 'depurar', null, { copia: b.id, archivo: b.archivo });
  }
}

/* ---------- acciones ---------- */

/** Declara «interrumpida» toda copia en curso sin latido reciente (la función murió) y deja dicho en qué paso se quedó. */
async function sweepStale() {
  const { data } = await admin.from('system_backups').select('id, iniciado_en, progreso').eq('estado', 'en_curso');
  for (const b of data ?? []) {
    const p = (b.progreso ?? {}) as Progress;
    const vivo = p.latido ?? new Date(b.iniciado_en).getTime();
    if (Date.now() - vivo < STALE_MS) continue;
    const donde = [p.fase, p.actual].filter(Boolean).join(' · ');
    await admin.from('system_backups').update({
      estado: 'error', terminado_en: new Date().toISOString(),
      error: `Interrumpida: la función dejó de responder${donde ? ` (último paso: ${donde.slice(0, 200)})` : ''}. Suele ser el límite de memoria o de tiempo del contenedor de funciones.`,
    }).eq('id', b.id).eq('estado', 'en_curso');
  }
}

/** Detiene a mano una copia en curso (por si quedó colgada). */
async function cancel(actor: string) {
  const { data } = await admin.from('system_backups').update({
    estado: 'error', terminado_en: new Date().toISOString(), error: 'Detenida manualmente.',
  }).eq('estado', 'en_curso').select('id');
  for (const b of data ?? []) await logEvent(b.id, 'detener', actor);
  return { detenidas: data?.length ?? 0 };
}

async function start(tipo: 'mensual' | 'manual', actor: string | null) {
  await sweepStale();
  const { data: running } = await admin.from('system_backups').select('id').eq('estado', 'en_curso').limit(1);
  if (running?.length) throw new HttpError(409, 'Ya hay una copia en curso. Espera a que termine.');
  if (tipo === 'mensual') {
    const b = bogota();
    const first = new Date(Date.UTC(Number(b.y), Number(b.m) - 1, 1, 5)).toISOString();
    const { data: dup } = await admin.from('system_backups').select('id').eq('tipo', 'mensual').in('estado', ['ok', 'en_curso']).gte('iniciado_en', first).limit(1);
    if (dup?.length) return { skipped: true };
    // El cron reintenta los primeros días del mes si la copia falló; se detiene tras 3 fallos para no repetir sin fin.
    const { count: fallos } = await admin.from('system_backups').select('id', { count: 'exact', head: true }).eq('tipo', 'mensual').eq('estado', 'error').gte('iniciado_en', first);
    if ((fallos ?? 0) >= 3) return { skipped: true, motivo: 'Tres intentos fallidos este mes; revisar el error y lanzar una copia manual.' };
  }
  const { data, error } = await admin.from('system_backups').insert({ tipo, creado_por: actor, progreso: { fase: 'iniciando' } }).select('id').single();
  if (error || !data) throw new HttpError(500, 'No se pudo registrar la copia.');
  await logEvent(data.id, tipo === 'mensual' ? 'programada' : 'crear', actor);
  // La petición queda abierta hasta que la copia termina: el runtime autoalojado solo concede unos segundos de trabajo
  // después de responder (waitUntil), y las copias se cortaban a los ~5 s. El portal no espera la respuesta: consulta el avance.
  await runBackup(data.id, tipo);
  return { id: data.id };
}

async function list() {
  await sweepStale();
  const { data } = await admin.from('system_backups')
    .select('id, tipo, estado, iniciado_en, terminado_en, partes, bytes, sha256, tablas, filas, archivos, bytes_archivos, progreso, error')
    .order('iniciado_en', { ascending: false }).limit(50);
  const b = bogota();
  const proxima = new Date(Date.UTC(Number(b.y), Number(b.m), 1, 7)).toISOString(); // día 1, 2:00 a. m. de Bogotá
  return { backups: data ?? [], proxima, conservar: KEEP };
}

async function download(actor: string, id: string) {
  const { data: b } = await admin.from('system_backups').select('id, estado, archivo, partes, bytes, sha256, iniciado_en').eq('id', id).maybeSingle();
  if (!b || b.estado !== 'ok' || !b.archivo) throw new HttpError(404, 'Esa copia no está disponible.');
  const paths = Array.from({ length: b.partes }, (_, i) => `${b.archivo}.part${pad(i + 1, 3)}`);
  const { data, error } = await admin.storage.from(BUCKET).createSignedUrls(paths, 900);
  if (error || !data) throw new HttpError(500, 'No se pudieron preparar las descargas.');
  const urls = data.map((x) => publicStorageUrl(x.signedUrl));
  if (urls.some((u) => !u)) throw new HttpError(500, 'Falta una parte de la copia en el bucket.');
  await logEvent(b.id, 'descargar', actor, { partes: b.partes });
  return { nombre: b.archivo.split('/').pop()!.replace(/\.zip$/, '') + '.zip', bytes: b.bytes, sha256: b.sha256, urls };
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body.action ?? '');
    if (action === 'cron') {
      if (!sameSecret(req.headers.get('x-cron-secret') ?? '', env('BACKUP_CRON_SECRET'))) throw new HttpError(401, 'No autorizado.');
      return json(await start('mensual', null));
    }
    const actor = await requireSistemas(req);
    if (action === 'list') return json(await list());
    if (action === 'create') return json(await start('manual', actor));
    if (action === 'cancel') return json(await cancel(actor));
    if (action === 'download') return json(await download(actor, String(body.id ?? '')));
    throw new HttpError(400, 'Acción desconocida.');
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error('[backups]', e);
    return json({ error: 'Error interno.' }, 500);
  }
});
