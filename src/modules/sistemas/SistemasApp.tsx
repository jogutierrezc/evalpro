import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import gsap from 'gsap';
import { AlertTriangle, CheckCircle2, DatabaseBackup, Download, Loader2, LogOut } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import {
  Copia, Listado, Progreso, crearCopia, descargarCopia, detenerCopia, fmtBytes, fmtFecha, fmtFechaCorta, fmtHora, fmtNum, listarCopias,
} from './api';
import './sistemas.css';

const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const mesClave = (iso: string) => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'America/Bogota' }).slice(0, 7);

const FASES: { id: NonNullable<Progreso['fase']>[]; texto: string }[] = [
  { id: ['iniciando', 'base_de_datos'], texto: 'Base de datos' },
  { id: ['archivos'], texto: 'Archivos de storage' },
  { id: ['guardando'], texto: 'Empaquetado y guardado' },
];

/** 0–1. La base pesa 40 %, los archivos 50 % y el guardado el resto. */
function avance(p: Progreso): number {
  if (p.fase === 'listo') return 1;
  if (p.fase === 'guardando') return 0.93;
  const t = p.tablas_total ? (p.tablas_hechas ?? 0) / p.tablas_total : 0;
  if (p.fase === 'archivos') return 0.4 + 0.5 * (p.archivos_total ? (p.archivos_hechos ?? 0) / p.archivos_total : 1);
  return 0.4 * t;
}

type Descarga = { id: string; pct: number } | null;

export function SistemasApp() {
  const { user, signOut } = useAuth();
  const root = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<Listado | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [dl, setDl] = useState<Descarga>(null);
  const [verif, setVerif] = useState<Record<string, boolean | null>>({});
  const entered = useRef(false);

  const load = useCallback(async () => {
    try { setData(await listarCopias()); setError(null); }
    catch (e: any) { setError(e?.message || 'No se pudo cargar el listado.'); }
  }, []);

  useEffect(() => { load(); }, [load]);

  const copias = data?.backups ?? [];
  const enCurso = copias.find((c) => c.estado === 'en_curso') ?? null;
  const ultima = copias.find((c) => c.estado === 'ok') ?? null;

  // Mientras hay una copia corriendo se consulta cada 2 s; si no, el listado se queda quieto.
  useEffect(() => {
    if (!enCurso) return;
    const t = window.setInterval(load, 2000);
    return () => window.clearInterval(t);
  }, [enCurso?.id, load]);

  // Entrada única al cargar los datos por primera vez: sube 8 px y aparece, escalonada. Sin movimiento si el usuario lo pide.
  useLayoutEffect(() => {
    if (!data || entered.current || !root.current) return;
    entered.current = true;
    const mm = gsap.matchMedia();
    mm.add('(prefers-reduced-motion: no-preference)', () => {
      gsap.from('[data-in]', { y: 8, opacity: 0, duration: 0.34, ease: 'power3.out', stagger: 0.05, clearProps: 'transform,opacity' });
    }, root);
    return () => mm.revert();
  }, [data]);

  // La barra se mueve con transform (scaleX) y se reajusta suave en cada consulta.
  const frac = enCurso ? avance(enCurso.progreso) : 0;
  useEffect(() => {
    if (bar.current) gsap.to(bar.current, { scaleX: frac, duration: 0.6, ease: 'power2.out', overwrite: true });
  }, [frac, enCurso?.id]);

  // Al terminar una copia, la ficha de la última copia se ilumina una vez.
  const prevRunning = useRef<string | null>(null);
  useEffect(() => {
    if (prevRunning.current && !enCurso && ultima && ultima.id === prevRunning.current && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      gsap.fromTo('[data-latest]', { backgroundColor: 'rgba(79,209,161,.14)' }, { backgroundColor: 'rgba(79,209,161,0)', duration: 1.4, ease: 'power2.out', clearProps: 'backgroundColor' });
    }
    prevRunning.current = enCurso?.id ?? null;
  }, [enCurso, ultima]);

  async function generar() {
    if (creating || enCurso) return;
    setCreating(true); setError(null);
    // La función responde cuando la copia termina (puede tardar minutos): no se espera, se consulta el avance.
    // Un error que llega enseguida es real (permisos, ya hay otra en curso); uno tardío suele ser solo el corte del proxy.
    const t0 = Date.now();
    crearCopia()
      .catch((e: any) => { if (Date.now() - t0 < 15000) setError(e?.message || 'No se pudo iniciar la copia.'); })
      .finally(() => { load(); });
    await new Promise((r) => setTimeout(r, 1500));
    await load();
    setCreating(false);
  }

  async function detener() {
    if (!window.confirm('¿Detener la copia en curso? Quedará marcada con error y podrás iniciar otra.')) return;
    setError(null);
    try { await detenerCopia(); } catch (e: any) { setError(e?.message || 'No se pudo detener la copia.'); }
    await load();
  }

  async function bajar(c: Copia) {
    if (dl) return;
    setDl({ id: c.id, pct: 0 }); setError(null);
    try {
      const r = await descargarCopia(c.id, (h, t) => setDl({ id: c.id, pct: t ? Math.min(100, Math.round((h / t) * 100)) : 0 }));
      setVerif((v) => ({ ...v, [c.id]: r.verificada }));
    } catch (e: any) { setError(e?.message || 'No se pudo descargar la copia.'); }
    finally { setDl(null); }
  }

  // Cobertura de los últimos 12 meses: ¿hay copia mensual correcta de cada uno?
  const cobertura = useMemo(() => {
    const ahora = mesClave(new Date().toISOString());
    let [y, m] = ahora.split('-').map(Number);
    const meses: { clave: string; etiqueta: string; estado: 'ok' | 'error' | 'falta' }[] = [];
    for (let i = 0; i < 12; i++) {
      const clave = `${y}-${String(m).padStart(2, '0')}`;
      const delMes = copias.filter((c) => c.tipo === 'mensual' && mesClave(c.iniciado_en) === clave);
      meses.unshift({ clave, etiqueta: MESES[m - 1], estado: delMes.some((c) => c.estado === 'ok') ? 'ok' : delMes.some((c) => c.estado === 'error') ? 'error' : 'falta' });
      m -= 1; if (m === 0) { m = 12; y -= 1; }
    }
    return meses;
  }, [copias]);

  return (
    <div className="sis" ref={root}>
      <header className="sis-top">
        <img className="sis-logo" src={`${import.meta.env.BASE_URL}brand/aluna-blanco.png`} alt="Aluna Eval" />
        <span className="sis-sep" aria-hidden />
        <span className="sis-area">Sistemas</span>
        <div className="sis-user">
          <span className="sis-who" title={user?.email ?? undefined}>{user?.full_name}</span>
          <button className="sis-btn sis-btn-quiet" onClick={() => signOut()}><LogOut size={16} aria-hidden /> Salir</button>
        </div>
      </header>

      <main className="sis-main">
        <div className="sis-head" data-in>
          <h1>Copias de seguridad</h1>
          <p>
            Base de datos y archivos de EvalPro en un solo .zip. Se genera sola el día 1 de cada mes a las 2:00 a. m.
            {data ? <> y se conservan las últimas {data.conservar} de cada tipo.</> : '.'}
          </p>
        </div>

        {error && (
          <div className="sis-alert" role="alert" data-in>
            <AlertTriangle size={18} aria-hidden />
            <span>{error}</span>
            <button className="sis-btn sis-btn-quiet" onClick={load}>Reintentar</button>
          </div>
        )}

        {!data && !error && <div className="sis-loading" role="status"><Loader2 size={18} className="sis-spin" aria-hidden /> Cargando copias…</div>}

        {data && (
          <>
            <section className="sis-latest" data-in data-latest aria-labelledby="sis-ultima">
              <div className="sis-latest-main">
                <h2 id="sis-ultima">Última copia correcta</h2>
                {ultima ? (
                  <>
                    <p className="sis-when">{fmtFecha(ultima.terminado_en || ultima.iniciado_en)}<span>{fmtHora(ultima.terminado_en || ultima.iniciado_en)}</span></p>
                    <dl className="sis-facts">
                      <div><dt>Tamaño</dt><dd>{fmtBytes(ultima.bytes)}</dd></div>
                      <div><dt>Tablas</dt><dd>{fmtNum(ultima.tablas)}</dd></div>
                      <div><dt>Filas</dt><dd>{fmtNum(ultima.filas)}</dd></div>
                      <div><dt>Archivos</dt><dd>{fmtNum(ultima.archivos)} · {fmtBytes(ultima.bytes_archivos)}</dd></div>
                      <div className="sis-wide"><dt>Huella SHA-256</dt><dd title={ultima.sha256 ?? ''}>{ultima.sha256 ? `${ultima.sha256.slice(0, 16)}…${ultima.sha256.slice(-8)}` : 'sin huella'}</dd></div>
                    </dl>
                  </>
                ) : (
                  <p className="sis-empty">Todavía no hay una copia correcta. Genera la primera cuando quieras.</p>
                )}
              </div>
              <div className="sis-latest-actions">
                {ultima && (
                  <button className="sis-btn sis-btn-primary" onClick={() => bajar(ultima)} disabled={!!dl} aria-busy={dl?.id === ultima.id}>
                    {dl?.id === ultima.id ? <Loader2 size={16} className="sis-spin" aria-hidden /> : <Download size={16} aria-hidden />}
                    {dl?.id === ultima.id ? `Descargando ${dl.pct} %` : 'Descargar'}
                  </button>
                )}
                <button className="sis-btn sis-btn-secondary" onClick={generar} disabled={creating || !!enCurso} aria-busy={creating || !!enCurso}>
                  {creating || enCurso ? <Loader2 size={16} className="sis-spin" aria-hidden /> : <DatabaseBackup size={16} aria-hidden />}
                  {enCurso ? 'Copia en curso' : 'Generar copia ahora'}
                </button>
                {ultima && verif[ultima.id] === true && <p className="sis-check ok"><CheckCircle2 size={15} aria-hidden /> Huella verificada en tu equipo</p>}
                {ultima && verif[ultima.id] === false && <p className="sis-check bad" role="alert"><AlertTriangle size={15} aria-hidden /> La huella no coincide: descarga otra vez</p>}
              </div>
            </section>

            {enCurso && (
              <section className="sis-run" aria-live="polite" aria-labelledby="sis-run-h" data-in>
                <div className="sis-run-top">
                  <h2 id="sis-run-h">Generando copia {enCurso.tipo === 'mensual' ? 'mensual' : 'manual'}</h2>
                  <span className="sis-pct">{Math.round(frac * 100)} %</span>
                </div>
                <div className="sis-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(frac * 100)}><div className="sis-fill" ref={bar} /></div>
                <ol className="sis-steps">
                  {FASES.map((f, i) => {
                    const actual = FASES.findIndex((x) => x.id.includes(enCurso.progreso.fase ?? 'iniciando'));
                    const estado = i < actual ? 'hecho' : i === actual ? 'activo' : 'espera';
                    const p = enCurso.progreso;
                    const detalle = i === 0 ? (p.tablas_total ? `${p.tablas_hechas ?? 0} de ${p.tablas_total} tablas · ${fmtNum(p.filas ?? 0)} filas` : 'Preparando')
                      : i === 1 ? (p.archivos_total != null ? `${p.archivos_hechos ?? 0} de ${p.archivos_total} archivos` : 'En espera')
                      : (estado === 'activo' ? 'Subiendo al bucket privado' : 'En espera');
                    return (
                      <li key={f.texto} data-estado={estado}>
                        <span className="sis-dot" aria-hidden />
                        <span>{f.texto}</span>
                        <span className="sis-step-d">{estado === 'hecho' ? 'Listo' : detalle}</span>
                      </li>
                    );
                  })}
                </ol>
                <button type="button" onClick={detener} className="sis-btn sis-btn-quiet" style={{ marginTop: 12 }}>Detener copia</button>
                {enCurso.progreso.actual && enCurso.progreso.fase !== 'guardando' && <p className="sis-now" title={enCurso.progreso.actual}>{enCurso.progreso.actual}</p>}
              </section>
            )}

            <section className="sis-cover" data-in aria-labelledby="sis-cob">
              <h2 id="sis-cob">Cobertura mensual</h2>
              <ol className="sis-months">
                {cobertura.map((m) => (
                  <li key={m.clave} data-estado={m.estado} aria-label={`${m.clave}: ${m.estado === 'ok' ? 'copia correcta' : m.estado === 'error' ? 'la copia falló' : 'sin copia mensual'}`}>
                    <span className="sis-tick" aria-hidden />
                    {m.etiqueta}
                  </li>
                ))}
              </ol>
              <p className="sis-next">Próxima copia automática: {fmtFecha(data.proxima)}, {fmtHora(data.proxima)}</p>
            </section>

            <section className="sis-hist" data-in aria-labelledby="sis-hist-h">
              <h2 id="sis-hist-h">Historial</h2>
              <div className="sis-table-wrap">
                <table>
                  <caption className="sr-only">Copias de seguridad registradas, de la más reciente a la más antigua</caption>
                  <thead><tr><th>Fecha</th><th className="sis-hide-s">Tipo</th><th>Estado</th><th className="sis-num sis-hide-s">Tamaño</th><th className="sis-hide-s">Contenido</th><th><span className="sr-only">Acciones</span></th></tr></thead>
                  <tbody>
                    {copias.length === 0 && <tr><td colSpan={6} className="sis-empty">Sin copias registradas.</td></tr>}
                    {copias.map((c) => (
                      <tr key={c.id}>
                        <td><span className="sis-date">{fmtFechaCorta(c.iniciado_en)}</span> <span className="sis-time">{fmtHora(c.iniciado_en)}</span></td>
                        <td className="sis-hide-s">{c.tipo === 'mensual' ? 'Mensual' : 'Manual'}</td>
                        <td>
                          <span className="sis-state" data-estado={c.estado}><span className="sis-only-s">{c.tipo === 'mensual' ? 'Mensual · ' : 'Manual · '}</span>{c.estado === 'ok' ? 'Correcta' : c.estado === 'en_curso' ? 'En curso' : 'Con error'}</span>
                          {c.estado === 'error' && c.error && <span className="sis-err" title={c.error}>{c.error}</span>}
                        </td>
                        <td className="sis-num sis-hide-s">{c.estado === 'ok' ? fmtBytes(c.bytes) : '—'}</td>
                        <td className="sis-hide-s sis-mono">{c.estado === 'ok' ? `${fmtNum(c.tablas)} tablas · ${fmtNum(c.filas)} filas · ${fmtNum(c.archivos)} archivos` : '—'}</td>
                        <td className="sis-act">
                          {c.estado === 'ok' && (
                            <button className="sis-btn sis-btn-quiet" onClick={() => bajar(c)} disabled={!!dl} aria-label={`Descargar la copia del ${fmtFechaCorta(c.iniciado_en)}`}>
                              {dl?.id === c.id ? <><Loader2 size={15} className="sis-spin" aria-hidden /> {dl.pct} %</> : <><Download size={15} aria-hidden /> Descargar</>}
                            </button>
                          )}
                          {verif[c.id] === true && dl?.id !== c.id && <span className="sis-check ok" title="Huella verificada"><CheckCircle2 size={15} aria-hidden /></span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <p className="sis-foot" data-in>
              La copia incluye datos personales y los hashes de contraseñas del sistema de acceso. Guárdala cifrada, con acceso restringido, y descárgala solo desde un equipo de confianza.
            </p>
          </>
        )}
      </main>
    </div>
  );
}

export default SistemasApp;
