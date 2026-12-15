import { supabase } from '../../lib/supabase';

export type EstadoCopia = 'en_curso' | 'ok' | 'error';

export interface Progreso {
  fase?: 'iniciando' | 'base_de_datos' | 'archivos' | 'guardando' | 'listo';
  tablas_total?: number;
  tablas_hechas?: number;
  filas?: number;
  archivos_total?: number;
  archivos_hechos?: number;
  actual?: string;
  segundos?: number;
  latido?: number;
}

export interface Copia {
  id: string;
  tipo: 'mensual' | 'manual';
  estado: EstadoCopia;
  iniciado_en: string;
  terminado_en: string | null;
  partes: number;
  bytes: number;
  sha256: string | null;
  tablas: number;
  filas: number;
  archivos: number;
  bytes_archivos: number;
  progreso: Progreso;
  error: string | null;
}

export interface Listado { backups: Copia[]; proxima: string; conservar: number }

async function call<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke('backups', { body });
  if (error) {
    // La función responde { error } con el estado HTTP; invoke lo deja en error.context.
    let msg = '';
    try { msg = (await (error as any).context?.json?.())?.error ?? ''; } catch { /* sin cuerpo */ }
    throw new Error(msg || 'No se pudo comunicar con el servicio de copias. Inténtalo de nuevo.');
  }
  if ((data as any)?.error) throw new Error((data as any).error);
  return data as T;
}

export const listarCopias = () => call<Listado>({ action: 'list' });
export const detenerCopia = () => call<{ detenidas: number }>({ action: 'cancel' });
export const crearCopia = () => call<{ id?: string; skipped?: boolean }>({ action: 'create' });

interface Descarga { nombre: string; bytes: number; sha256: string | null; urls: string[] }

export interface ResultadoDescarga { verificada: boolean | null }

/**
 * Baja las partes del .zip una a una (con avance), las une, comprueba la huella SHA-256 y guarda el archivo.
 * verificada: true/false si hay huella y cabe en memoria comprobarla; null si no se pudo comprobar.
 */
export async function descargarCopia(id: string, onProgress: (hecho: number, total: number) => void): Promise<ResultadoDescarga> {
  const d = await call<Descarga>({ action: 'download', id });
  const partes: Blob[] = [];
  let hecho = 0;
  for (const url of d.urls) {
    const r = await fetch(url);
    if (!r.ok || !r.body) throw new Error('Se cortó la descarga de una parte. Vuelve a intentarlo.');
    const lector = r.body.getReader();
    const trozos: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await lector.read();
      if (done) break;
      trozos.push(value);
      hecho += value.length;
      onProgress(hecho, d.bytes);
    }
    partes.push(new Blob(trozos as BlobPart[]));
  }
  const zip = new Blob(partes, { type: 'application/zip' });
  let verificada: boolean | null = null;
  if (d.sha256 && zip.size === d.bytes && zip.size < 800 * 1024 * 1024) {
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', await zip.arrayBuffer()));
    verificada = Array.from(h).map((b) => b.toString(16).padStart(2, '0')).join('') === d.sha256;
  } else if (zip.size !== d.bytes) {
    verificada = false;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(zip);
  a.download = d.nombre;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  return { verificada };
}

export const fmtBytes = (n: number) => {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / 1024 ** i;
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
};

const opts: Intl.DateTimeFormatOptions = { timeZone: 'America/Bogota' };
export const fmtFecha = (iso: string) => new Date(iso).toLocaleDateString('es-CO', { ...opts, day: 'numeric', month: 'long', year: 'numeric' });
export const fmtFechaCorta = (iso: string) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('es-CO', { ...opts, day: '2-digit', month: 'short', year: 'numeric' }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.day} ${p.month.replace('.', '')} ${p.year}`;
};
export const fmtHora = (iso: string) => new Date(iso).toLocaleTimeString('es-CO', { ...opts, hour: 'numeric', minute: '2-digit', hour12: true }).replace(/\s/g, '\u00a0');
export const fmtNum = (n: number) => n.toLocaleString('es-CO');
