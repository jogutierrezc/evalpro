import { supabase } from '../../lib/supabase';
import type { Resultados } from './resultados';

/** Plantilla institucional del acta según el campus. El código es trazabilidad ISO 9001: no se edita a mano. */
export type Plantilla = 'BUC' | 'VAL' | 'CUC';

export interface PlantillaInfo {
  campus: string;
  codigo: string;
  version: string;
  aprobacion: string;
  /** Logo de Acreditación Institucional Alta Calidad en el encabezado (solo Bucaramanga). */
  acreditada: boolean;
  cambios: string[];
}

export const PLANTILLAS: Record<Plantilla, PlantillaInfo> = {
  BUC: {
    campus: 'Bucaramanga', codigo: 'GED-FT-032-BUC', version: '09', aprobacion: '01/12/2025', acreditada: true,
    cambios: [
      'Se ajusta logos del encabezado:',
      'Se incluye el logotipo para Acreditación Institucional Nacional Alta Calidad.',
      'Se incluye el logo de la agencia EQUAA junto a la inscripción “Acreditación Internacional Multicampus”.',
      '',
      'Se ajusta la trazabilidad del formato a GED-FT-032-BUC.',
      '',
      'Se ajustan entradas y presentación del control de cambios, según Procedimiento de Control de Documentos y Registros.',
    ],
  },
  VAL: { campus: 'Valledupar', codigo: 'GED-FT-004-VAL', version: '0', aprobacion: '01/12/2025', acreditada: false, cambios: ['Versión de prueba.'] },
  CUC: { campus: 'Cúcuta', codigo: 'GED-FT-004-CUC', version: '0', aprobacion: '01/12/2025', acreditada: false, cambios: ['Versión de prueba.'] },
};

/** Deduce la plantilla del campus del usuario; Bucaramanga si no se reconoce. */
export function plantillaDeCampus(campus: string | null | undefined): Plantilla {
  const c = (campus || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (c.includes('valledupar')) return 'VAL';
  if (c.includes('cucuta')) return 'CUC';
  return 'BUC';
}

export interface Compromiso {
  id: string;
  act: string;
  resp: string;
  fecha: string; // YYYY-MM-DD
}

export interface ActaRow {
  id: string;
  evaluation_id: string;
  evaluator_id: string;
  evaluated_id: string;
  period_id: string | null;
  oficina: string;
  plantilla: Plantilla;
  numero: string;
  fecha: string | null;
  lugar: string;
  hora_inicio: string | null;
  hora_fin: string | null;
  objetivo: string;
  asistentes: string;
  tipo: 'nueva' | 'lectura';
  seguimiento: string;
  agenda: string;
  desarrollo: string;
  convocatoria: string;
  compromisos: Compromiso[];
  anexo: string;
  transcriptor: string;
  evaluator_signed_at: string | null;
  evaluator_sign_id: string | null;
  evaluated_signed_at: string | null;
  evaluated_sign_id: string | null;
  content_hash: string | null;
  /** Foto de los resultados por criterio (tabla y mapa de competencias del Desarrollo). null = no se incluyen. */
  resultados: Resultados | null;
  /** Anulación (transparencia): el acta se conserva con sus firmas, marcada como anulada. */
  anulada_at: string | null;
  anulada_por: string | null;
  anulada_motivo: string | null;
  /** Acta nueva que reemplaza a una anulada, con la nota que lo deja dicho. */
  reemplaza_a: string | null;
  nota_reemplazo: string | null;
}

export interface Person {
  id: string;
  nombre: string;
  cargo: string;
  email?: string | null;
}

export type ActaState = 'sin' | 'borrador' | 'espera' | 'firmada';

export const STATE_LABEL: Record<ActaState, string> = {
  sin: 'Sin acta',
  borrador: 'Borrador',
  espera: 'Esperando firmas',
  firmada: 'Firmada',
};

export function actaState(a: ActaRow | null | undefined): ActaState {
  if (!a) return 'sin';
  if (a.evaluator_signed_at && a.evaluated_signed_at) return 'firmada';
  if (a.evaluator_signed_at || a.evaluated_signed_at) return 'espera';
  const touched = a.numero || a.objetivo || a.lugar || a.desarrollo || a.compromisos.some((c) => c.act || c.resp);
  return touched ? 'borrador' : 'sin';
}

export const isLocked = (a: ActaRow) => !!(a.evaluator_signed_at || a.evaluated_signed_at);
export const isAnulada = (a: Pick<ActaRow, 'anulada_at'>) => !!a.anulada_at;

/** La base devuelve time como HH:MM:SS; los inputs usan HH:MM. */
export const hhmm = (t: string | null | undefined) => (t ? t.slice(0, 5) : '');

export function normalizeActa(raw: any): ActaRow {
  return {
    ...raw,
    plantilla: raw.plantilla in PLANTILLAS ? raw.plantilla : 'BUC',
    hora_inicio: raw.hora_inicio ? hhmm(raw.hora_inicio) : null,
    hora_fin: raw.hora_fin ? hhmm(raw.hora_fin) : null,
    compromisos: Array.isArray(raw.compromisos) ? raw.compromisos : [],
    resultados: raw.resultados && Array.isArray(raw.resultados.sections) ? raw.resultados : null,
    anulada_at: raw.anulada_at ?? null, anulada_por: raw.anulada_por ?? null, anulada_motivo: raw.anulada_motivo ?? null,
    reemplaza_a: raw.reemplaza_a ?? null, nota_reemplazo: raw.nota_reemplazo ?? null,
  } as ActaRow;
}

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

export function fechaLarga(iso: string | null | undefined) {
  if (!iso) return '';
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return `${d} de ${MESES[m - 1]} de ${y}`;
}
export function fechaCorta(iso: string | null | undefined) {
  if (!iso) return '';
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
}
export function hora12(t: string | null | undefined) {
  if (!t) return '';
  let [h, m] = hhmm(t).split(':').map(Number);
  const suf = h >= 12 ? 'p. m.' : 'a. m.';
  h = h % 12 || 12;
  return `${h}:${String(m).padStart(2, '0')} ${suf}`;
}
export function sello(iso: string) {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const VERB = /^[a-záéíóúñ]{2,}(ar|er|ir)(se|le|lo|la|les|los|las|me|nos)?$/i;
export const startsWithVerb = (text: string) => {
  const w = text.trim().split(/\s+/)[0] || '';
  return !w || VERB.test(w);
};

/** Campos que faltan para poder firmar. Misma regla que valida la Edge Function. */
export function faltantes(a: ActaRow): string[] {
  const m: string[] = [];
  if (!a.oficina.trim()) m.push('Oficina productora');
  if (!a.numero.trim()) m.push('No. de acta');
  if (!a.fecha) m.push('Fecha');
  if (!a.lugar.trim()) m.push('Lugar');
  if (!a.hora_inicio) m.push('Hora de inicio');
  if (!a.hora_fin) m.push('Hora final');
  else if (a.hora_inicio && a.hora_fin <= a.hora_inicio) m.push('Hora final posterior al inicio');
  if (!a.objetivo.trim()) m.push('Objetivo');
  if (!a.asistentes.trim()) m.push('Asistentes');
  if (!a.desarrollo.trim()) m.push('Desarrollo (IV)');
  const ok = a.compromisos.filter((c) => c.act.trim() && c.resp.trim() && c.fecha);
  if (!ok.length) m.push('Al menos un compromiso completo');
  else if (ok.length < a.compromisos.length) m.push('Completar o quitar compromisos vacíos');
  return m;
}
export const TOTAL_CHECKS = 11;

export const newId = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random()));

/** Nombre corto para firmas y responsables: primer nombre y primer apellido. */
export function shortName(full: string) {
  const p = full.trim().split(/\s+/);
  if (p.length <= 2) return full.trim();
  return `${p[0]} ${p[p.length === 3 ? 1 : p.length - 2]}`;
}

export const publicSignUrl = (token: string) =>
  `${window.location.origin}${import.meta.env.BASE_URL}?module=firmar&t=${encodeURIComponent(token)}`;

/** Llama a la Edge Function y devuelve el mensaje de error legible del servidor. */
export async function callOtp<T = any>(body: Record<string, unknown>): Promise<{ data?: T; error?: string; extra?: any }> {
  const { data, error } = await supabase.functions.invoke('feedback-otp', { body });
  if (!error) return { data: data as T };
  try {
    const ctx = (error as any).context;
    const payload = ctx && typeof ctx.json === 'function' ? await ctx.json() : null;
    if (payload?.error) return { error: payload.error, extra: payload };
  } catch { /* cae al mensaje genérico */ }
  return { error: 'No se pudo contactar el servicio de firma. Revisa tu conexión e inténtalo de nuevo.' };
}
