import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { gsap } from 'gsap';
import { AlertCircle, ArrowLeft, Check, Lock, RotateCcw, Save, Search } from 'lucide-react';
import { supabase, Role } from '../../lib/supabase';
import { CONFIGURED, MODULES, clearPermissionsCache, legacyAllows } from '../../lib/permissions';
import { normKey } from '../../lib/evaluationRelations';

interface FormTypeRow { key: string; label: string; roles: string[] | null }
interface Relation {
  id?: number;
  form_type_key: string;
  evaluator_role_key: string;
  evaluated_role_key: string;
  evaluator_role_id?: string | null;
  evaluated_role_id?: string | null;
}

type Tab = 'modulos' | 'autoevaluacion' | 'evalua';

const sameKey = (a: string, b: string) => normKey(a) === normKey(b);
const pair = (form: string, role: string) => `${form}||${role}`;
const symDiff = <T,>(a: Set<T>, b: Set<T>) => { let n = 0; a.forEach((v) => { if (!b.has(v)) n++; }); b.forEach((v) => { if (!a.has(v)) n++; }); return n; };
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const ASSIGNABLE = MODULES.filter((m) => !m.systemsOnly && !m.adminOnly && !m.locked);
const ALWAYS = MODULES.filter((m) => m.locked);
const ADMIN_ONLY = MODULES.filter((m) => m.adminOnly && !m.systemsOnly);

function Switch({ checked, onChange, disabled, label }: { checked: boolean; onChange: () => void; disabled?: boolean; label: string }) {
  return (
    <>
      <input type="checkbox" role="switch" className="peer sr-only" checked={checked} disabled={disabled} onChange={onChange} aria-label={label} />
      <span
        aria-hidden
        className="relative h-5 w-9 shrink-0 rounded-full bg-slate-300 transition-colors duration-150 ease-out after:absolute after:left-0.5 after:top-0.5 after:h-4 after:w-4 after:rounded-full after:bg-white after:shadow-sm after:transition-transform after:duration-150 after:ease-out after:content-[''] peer-checked:bg-blue-700 peer-checked:after:translate-x-4 peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-blue-700 peer-disabled:opacity-50"
      />
    </>
  );
}

function SearchBox({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <div className="relative">
      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden />
      <input type="search" value={value} onChange={(e) => onChange(e.target.value)} placeholder={label} aria-label={label} className="ui-input w-52 pl-8" />
    </div>
  );
}

export default function RolePermissionsPanel({ role, allRoles, onBack }: { role: Role; allRoles: Role[]; onBack: () => void }) {
  const [tab, setTab] = useState<Tab>('modulos');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const [configured, setConfigured] = useState(false);
  const [granted, setGranted] = useState<Set<string>>(new Set());
  const [baseGranted, setBaseGranted] = useState<Set<string>>(new Set());

  const [formTypes, setFormTypes] = useState<FormTypeRow[]>([]);
  const [selfForms, setSelfForms] = useState<Set<string>>(new Set());
  const [baseSelf, setBaseSelf] = useState<Set<string>>(new Set());
  const [evaluates, setEvaluates] = useState<Set<string>>(new Set()); // `${form}||${clave del rol evaluado}`
  const [baseEvaluates, setBaseEvaluates] = useState<Set<string>>(new Set());
  const [orphans, setOrphans] = useState(0);

  const [activeForm, setActiveForm] = useState<string | null>(null);
  const [roleQuery, setRoleQuery] = useState('');
  const [formQuery, setFormQuery] = useState('');
  const scope = useRef<HTMLDivElement>(null);
  const entered = useRef(false);

  const isMineRole = useCallback((id?: string | null, key?: string | null) => id === role.id || (!!key && sameKey(key, role.key)), [role.id, role.key]);
  const isSelfRel = (r: Relation) =>
    (!!r.evaluator_role_id && r.evaluator_role_id === r.evaluated_role_id) || sameKey(r.evaluator_role_key, r.evaluated_role_key);

  const load = useCallback(async () => {
    setLoading(true);
    const [permRes, ftRes, relRes] = await Promise.all([
      supabase.from('role_permissions').select('module_id').eq('role_key', role.key),
      supabase.from('form_types').select('key,label,roles').order('label'),
      supabase.from('form_type_relations').select('*'),
    ]);

    const perms = permRes.error ? [] : ((permRes.data as any[]) || []).map((r) => r.module_id as string);
    const isConfigured = perms.includes(CONFIGURED);
    setConfigured(isConfigured);
    // Sin configurar: se parte de lo que el rol ve hoy, para que guardar no cambie nada por sorpresa.
    const g = new Set(isConfigured ? perms : MODULES.filter((m) => !m.systemsOnly && !m.adminOnly && legacyAllows(role.key, m.legacyRoles)).map((m) => m.id));
    setGranted(g);
    setBaseGranted(new Set(g));

    const fts = ((ftRes.data as FormTypeRow[]) || []);
    setFormTypes(fts);
    const rels = ((relRes.data as Relation[]) || []);
    const formsWithRels = new Set(rels.map((r) => r.form_type_key));

    // Autoevaluación: una relación rol→mismo rol. Solo en formularios sin ninguna relación vale el campo antiguo form_types.roles.
    const self = new Set<string>();
    fts.forEach((ft) => {
      const viaRel = rels.some((r) => r.form_type_key === ft.key && isMineRole(r.evaluator_role_id, r.evaluator_role_key) && isSelfRel(r));
      const viaLegacy = !formsWithRels.has(ft.key) && (ft.roles || []).some((r) => sameKey(r, role.key));
      if (viaRel || viaLegacy) self.add(ft.key);
    });
    setSelfForms(self);
    setBaseSelf(new Set(self));

    // Evalúa a: se normaliza cada rol evaluado a la clave vigente; si ya no existe, es una relación huérfana.
    const ev = new Set<string>();
    const original = new Set<string>();
    let orphanCount = 0;
    rels.filter((r) => isMineRole(r.evaluator_role_id, r.evaluator_role_key) && !isSelfRel(r)).forEach((r) => {
      const target = allRoles.find((x) => x.id === r.evaluated_role_id) || allRoles.find((x) => sameKey(x.key, r.evaluated_role_key));
      if (target) { ev.add(pair(r.form_type_key, target.key)); original.add(pair(r.form_type_key, target.key)); }
      else { original.add(pair(r.form_type_key, r.evaluated_role_key)); orphanCount++; }
    });
    setEvaluates(ev);
    setBaseEvaluates(original);
    setOrphans(orphanCount);
    setActiveForm((cur) => cur ?? fts[0]?.key ?? null);
    setLoading(false);
  }, [role.key, role.id, allRoles, isMineRole]);

  useEffect(() => { load(); }, [load]);

  // Una sola entrada al abrir el panel; el cambio de pestaña usa la transición CSS corta.
  useLayoutEffect(() => {
    if (loading || entered.current || !scope.current) return;
    entered.current = true;
    const mm = gsap.matchMedia();
    mm.add('(prefers-reduced-motion: no-preference)', () => {
      gsap.from('[data-rise]', { autoAlpha: 0, y: 10, duration: 0.45, ease: 'expo.out', stagger: 0.06, clearProps: 'transform,opacity,visibility' });
    }, scope.current);
    return () => mm.revert();
  }, [loading]);

  const toggle = <T,>(set: Set<T>, setter: (s: Set<T>) => void, value: T) => {
    const next = new Set(set);
    if (next.has(value)) next.delete(value); else next.add(value);
    setter(next);
    setMessage(null);
  };

  const otherRoles = useMemo(
    () => allRoles.filter((r) => r.id !== role.id).sort((a, b) => a.label.trim().localeCompare(b.label.trim())),
    [allRoles, role.id],
  );

  const assignableIds = useMemo(() => new Set(ASSIGNABLE.map((m) => m.id)), []);
  const pick = (s: Set<string>) => new Set([...s].filter((id) => assignableIds.has(id)));
  const changes = {
    modulos: symDiff(pick(granted), pick(baseGranted)),
    autoevaluacion: symDiff(selfForms, baseSelf),
    evalua: symDiff(evaluates, baseEvaluates),
  };
  const dirty = changes.modulos + changes.autoevaluacion + changes.evalua;
  const canSave = !saving && (dirty > 0 || !configured);

  function discard() {
    setGranted(new Set(baseGranted));
    setSelfForms(new Set(baseSelf));
    // Se excluyen las relaciones huérfanas: no se pueden mostrar y se retiran al guardar.
    setEvaluates(new Set([...baseEvaluates].filter((k) => allRoles.some((r) => k.endsWith(`||${r.key}`)))));
    setMessage(null);
  }

  const roleId = (key: string) => allRoles.find((r) => sameKey(r.key, key))?.id || null;
  const selfRow = (form: string, key: string): Relation => ({
    form_type_key: form, evaluator_role_key: key, evaluated_role_key: key, evaluator_role_id: roleId(key), evaluated_role_id: roleId(key),
  });

  async function save() {
    setSaving(true);
    setMessage(null);
    try {
      // 1) Módulos: se reemplazan las filas del rol y se marca como configurado.
      const del = await supabase.from('role_permissions').delete().eq('role_key', role.key);
      if (del.error) throw del.error;
      const rows = [CONFIGURED, ...ASSIGNABLE.filter((m) => granted.has(m.id)).map((m) => m.id)].map((module_id) => ({ role_key: role.key, module_id }));
      const ins = await supabase.from('role_permissions').insert(rows);
      if (ins.error) throw ins.error;

      // Relaciones actuales por formulario: un formulario sin ninguna usa la regla antigua (form_types.roles).
      // En cuanto se le crea la primera, esa regla deja de valer; por eso se pasan a relaciones los roles que ya se autoevaluaban.
      const { data: relNow, error: relErr } = await supabase.from('form_type_relations').select('*');
      if (relErr) throw relErr;
      const relCount = new Map<string, number>();
      ((relNow as Relation[]) || []).forEach((r) => relCount.set(r.form_type_key, (relCount.get(r.form_type_key) || 0) + 1));

      const rolesOf = (ft: FormTypeRow) => {
        const others = (ft.roles || []).filter((r) => !sameKey(r, role.key));
        return selfForms.has(ft.key) ? [...others, role.key] : others;
      };
      const ensureRelations = async (ft: FormTypeRow) => {
        if ((relCount.get(ft.key) || 0) > 0) return;
        const legacy = rolesOf(ft).map((k) => selfRow(ft.key, k));
        if (legacy.length) {
          const r = await supabase.from('form_type_relations').insert(legacy);
          if (r.error) throw r.error;
          relCount.set(ft.key, legacy.length);
        }
      };

      // 2) Autoevaluación: relación rol→mismo rol, y el campo antiguo se mantiene al día.
      for (const ft of formTypes) {
        const had = baseSelf.has(ft.key);
        const wants = selfForms.has(ft.key);
        if (had === wants) continue;
        const next = rolesOf(ft);
        const up = await supabase.from('form_types').update({ roles: next }).eq('key', ft.key);
        if (up.error) throw up.error;
        if (wants) {
          if ((relCount.get(ft.key) || 0) === 0) await ensureRelations({ ...ft, roles: next });
          else {
            const i = await supabase.from('form_type_relations').insert(selfRow(ft.key, role.key));
            if (i.error) throw i.error;
            relCount.set(ft.key, (relCount.get(ft.key) || 0) + 1);
          }
        } else {
          const d = await supabase.from('form_type_relations').delete().eq('form_type_key', ft.key)
            .or(`and(evaluator_role_id.eq.${role.id},evaluated_role_id.eq.${role.id}),and(evaluator_role_key.eq.${role.key},evaluated_role_key.eq.${role.key})`);
          if (d.error) throw d.error;
          relCount.set(ft.key, Math.max(0, (relCount.get(ft.key) || 1) - 1));
        }
      }

      // 3) Evalúa a: por formulario se insertan las nuevas y solo después se retiran las anteriores, así un fallo no deja el formulario sin relaciones.
      const touched = new Set<string>();
      evaluates.forEach((k) => { if (!baseEvaluates.has(k)) touched.add(k.split('||')[0]); });
      baseEvaluates.forEach((k) => { if (!evaluates.has(k)) touched.add(k.split('||')[0]); });
      for (const formKey of touched) {
        const ft = formTypes.find((f) => f.key === formKey);
        const { data: oldRows, error: oe } = await supabase.from('form_type_relations').select('*').eq('form_type_key', formKey)
          .or(`evaluator_role_id.eq.${role.id},evaluator_role_key.eq.${role.key}`);
        if (oe) throw oe;
        const oldIds = ((oldRows as Relation[]) || []).filter((r) => !isSelfRel(r)).map((r) => r.id).filter((x): x is number => x != null);

        if (ft) await ensureRelations(ft);
        const inserts = Array.from(evaluates).filter((k) => k.startsWith(`${formKey}||`)).map((k) => {
          const evaluated = k.slice(formKey.length + 2);
          return { form_type_key: formKey, evaluator_role_key: role.key, evaluated_role_key: evaluated, evaluator_role_id: role.id, evaluated_role_id: roleId(evaluated) };
        });
        if (inserts.length) {
          const i = await supabase.from('form_type_relations').insert(inserts);
          if (i.error) throw i.error;
        }
        if (oldIds.length) {
          const d = await supabase.from('form_type_relations').delete().in('id', oldIds);
          if (d.error) throw d.error;
        }
      }

      clearPermissionsCache();
      await load();
      setMessage({ kind: 'ok', text: 'Cambios guardados. Las personas con este rol los verán al volver a cargar la página.' });
    } catch (err: any) {
      console.error('Error guardando permisos del rol', err);
      setMessage({ kind: 'error', text: `No se pudo guardar: ${err?.message || 'error desconocido'}. Si dice que role_permissions no existe, ejecute la migración 20261123000000_role_permissions.sql.` });
    } finally {
      setSaving(false);
    }
  }

  if (loading && formTypes.length === 0) {
    return (
      <div aria-busy="true" aria-label="Cargando permisos">
        <div className="mb-4 h-5 w-32 animate-pulse rounded bg-slate-200" />
        <div className="mb-6 h-7 w-64 animate-pulse rounded bg-slate-200" />
        <div className="ui-card divide-y divide-slate-100">
          {Array.from({ length: 6 }).map((_, i) => <div key={i} className="h-14 animate-pulse bg-slate-50/60" />)}
        </div>
      </div>
    );
  }

  const evaluatesTotal = evaluates.size;
  const TABS: { id: Tab; label: string; count: string; hint: string }[] = [
    { id: 'modulos', label: 'Módulos', count: `${[...granted].filter((id) => assignableIds.has(id)).length}/${ASSIGNABLE.length}`, hint: 'Opciones del menú que ve este rol.' },
    { id: 'autoevaluacion', label: 'Se autoevalúa en', count: String(selfForms.size), hint: 'Formularios que este rol responde sobre sí mismo.' },
    { id: 'evalua', label: 'Evalúa a', count: String(evaluatesTotal), hint: 'Elija un formulario y marque los roles a los que este rol puede evaluar con él.' },
  ];

  const activeFt = formTypes.find((f) => f.key === activeForm) || null;
  const rq = normKey(roleQuery).replace(/_/g, ' ');
  const shownRoles = otherRoles.filter((r) => !rq || `${normKey(r.label)} ${normKey(r.key)}`.replace(/_/g, ' ').includes(rq));
  const fq = normKey(formQuery).replace(/_/g, ' ');
  const shownForms = formTypes.filter((f) => !fq || normKey(f.label).replace(/_/g, ' ').includes(fq));

  const setAllShown = (on: boolean) => {
    if (!activeFt) return;
    const next = new Set(evaluates);
    shownRoles.forEach((r) => { const k = pair(activeFt.key, r.key); if (on) next.add(k); else next.delete(k); });
    setEvaluates(next);
    setMessage(null);
  };

  return (
    <div ref={scope}>
      <button onClick={onBack} className="mb-3 inline-flex items-center gap-1.5 rounded text-sm text-slate-600 hover:text-slate-900">
        <ArrowLeft className="h-4 w-4" aria-hidden /> Volver a roles
      </button>

      <div data-rise className="sticky top-0 z-10 -mx-1 mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-[var(--c-canvas)] px-1 pb-3 pt-1">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-xl font-semibold text-slate-900">{role.label.trim()}</h2>
            <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-600">{role.key}</code>
          </div>
          <p className="mt-0.5 text-sm text-slate-500">
            {configured ? 'Permisos configurados para este rol.' : 'Este rol usa el comportamiento predeterminado. Al guardar quedará configurado con lo que ve marcado.'}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <span className={`text-sm tabular transition-opacity duration-150 ${dirty ? 'text-slate-700 opacity-100' : 'opacity-0'}`} aria-live="polite">
            {dirty ? plural(dirty, 'cambio sin guardar', 'cambios sin guardar') : ''}
          </span>
          <button onClick={discard} disabled={!dirty || saving} className="ui-btn-secondary"><RotateCcw className="h-4 w-4" aria-hidden /> Descartar</button>
          <button onClick={save} disabled={!canSave} className="ui-btn-primary"><Save className="h-4 w-4" aria-hidden /> {saving ? 'Guardando…' : 'Guardar cambios'}</button>
        </div>
      </div>

      {message && (
        <div role="status" className={`animate-in mb-4 flex items-start gap-2 rounded-md border px-3 py-2 text-sm ${message.kind === 'ok' ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-red-200 bg-red-50 text-red-800'}`}>
          {message.kind === 'ok' ? <Check className="mt-0.5 h-4 w-4 shrink-0" aria-hidden /> : <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />}
          {message.text}
        </div>
      )}

      <div data-rise role="tablist" aria-label="Secciones de permisos" className="flex gap-1 border-b border-slate-200">
        {TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`-mb-px flex items-center gap-2 border-b-2 px-4 py-2 text-sm font-medium transition-colors ${tab === t.id ? 'border-blue-700 text-blue-800' : 'border-transparent text-slate-500 hover:text-slate-800'}`}
          >
            {t.label}
            <span className={`rounded-full px-1.5 text-xs tabular ${tab === t.id ? 'bg-blue-50 text-blue-800' : 'bg-slate-100 text-slate-500'}`}>{t.count}</span>
            {changes[t.id] > 0 && <span className="h-1.5 w-1.5 rounded-full bg-amber-500" title="Tiene cambios sin guardar" aria-label="Tiene cambios sin guardar" />}
          </button>
        ))}
      </div>
      <p data-rise className="mb-4 mt-3 text-sm text-slate-500">{TABS.find((t) => t.id === tab)?.hint}</p>

      <div key={tab} className="animate-in" data-rise>
        {tab === 'modulos' && (
          <div className="grid gap-4">
            <section className="ui-card">
              <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2.5">
                <h3 className="text-sm font-semibold text-slate-900">Se pueden asignar</h3>
                <div className="flex gap-3 text-sm">
                  <button onClick={() => { setGranted(new Set([...granted, ...ASSIGNABLE.map((m) => m.id)])); setMessage(null); }} className="font-medium text-blue-700 hover:underline">Marcar todos</button>
                  <button onClick={() => { setGranted(new Set([...granted].filter((id) => !assignableIds.has(id)))); setMessage(null); }} className="font-medium text-slate-600 hover:underline">Quitar todos</button>
                </div>
              </div>
              <ul className="divide-y divide-slate-100">
                {ASSIGNABLE.map((m) => (
                  <li key={m.id}>
                    <label className="flex cursor-pointer items-center gap-4 px-4 py-3 transition-colors hover:bg-slate-50">
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-medium text-slate-900">{m.label}</span>
                        <span className="block text-sm text-slate-500">{m.description}</span>
                      </span>
                      <Switch checked={granted.has(m.id)} onChange={() => toggle(granted, setGranted, m.id)} label={m.label} />
                    </label>
                  </li>
                ))}
              </ul>
            </section>

            <section className="ui-card px-4 py-3">
              <h3 className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-slate-900"><Check className="h-4 w-4 text-emerald-600" aria-hidden /> Siempre visibles para todos los roles</h3>
              <ul className="flex flex-wrap gap-1.5">
                {ALWAYS.map((m) => <li key={m.id} className="rounded-md bg-slate-100 px-2 py-1 text-sm text-slate-700" title={m.description}>{m.label}</li>)}
              </ul>
            </section>

            <section className="ui-card px-4 py-3">
              <h3 className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-slate-900"><Lock className="h-4 w-4 text-slate-500" aria-hidden /> Solo administración</h3>
              <ul className="flex flex-wrap gap-1.5">
                {ADMIN_ONLY.map((m) => <li key={m.id} className="rounded-md bg-slate-100 px-2 py-1 text-sm text-slate-500" title={m.description}>{m.label}</li>)}
              </ul>
            </section>
          </div>
        )}

        {tab === 'autoevaluacion' && (
          <section className="ui-card">
            {formTypes.length > 8 && (
              <div className="border-b border-slate-100 px-4 py-2.5"><SearchBox value={formQuery} onChange={setFormQuery} label="Buscar formulario" /></div>
            )}
            <ul className="divide-y divide-slate-100">
              {shownForms.map((ft) => (
                <li key={ft.key}>
                  <label className="flex cursor-pointer items-center gap-4 px-4 py-3 transition-colors hover:bg-slate-50">
                    <span className="min-w-0 flex-1 text-sm font-medium text-slate-900">{ft.label}</span>
                    <Switch checked={selfForms.has(ft.key)} onChange={() => toggle(selfForms, setSelfForms, ft.key)} label={`Se autoevalúa en ${ft.label}`} />
                  </label>
                </li>
              ))}
              {formTypes.length === 0 && <li className="px-4 py-8 text-center text-sm text-slate-500">No hay formularios creados todavía.</li>}
              {formTypes.length > 0 && shownForms.length === 0 && <li className="px-4 py-8 text-center text-sm text-slate-500">Ningún formulario coincide con la búsqueda.</li>}
            </ul>
          </section>
        )}

        {tab === 'evalua' && (
          <>
            {orphans > 0 && (
              <div className="mb-4 flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                {plural(orphans, 'relación apunta', 'relaciones apuntan')} a roles que ya no existen. Se eliminarán al guardar.
              </div>
            )}
            {formTypes.length === 0 ? (
              <div className="ui-card px-4 py-8 text-center text-sm text-slate-500">No hay formularios creados todavía.</div>
            ) : (
              <div className="grid items-start gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
                <nav aria-label="Formularios" className="ui-card overflow-hidden">
                  <ul className="max-h-[28rem] divide-y divide-slate-100 overflow-y-auto">
                    {formTypes.map((ft) => {
                      const n = otherRoles.filter((r) => evaluates.has(pair(ft.key, r.key))).length;
                      const on = ft.key === activeForm;
                      return (
                        <li key={ft.key}>
                          <button
                            onClick={() => { setActiveForm(ft.key); setRoleQuery(''); }}
                            aria-current={on ? 'true' : undefined}
                            className={`flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-sm transition-colors ${on ? 'bg-blue-50 font-medium text-blue-900' : 'text-slate-800 hover:bg-slate-50'}`}
                          >
                            <span className="min-w-0">{ft.label}</span>
                            <span className={`shrink-0 text-xs tabular ${n ? (on ? 'font-medium text-blue-800' : 'font-medium text-slate-700') : 'text-slate-400'}`}>{n || '—'}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </nav>

                <section className="ui-card" aria-label={activeFt ? `Roles evaluados en ${activeFt.label}` : undefined}>
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-4 py-3">
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold text-slate-900">{activeFt?.label}</h3>
                      <p className="text-sm text-slate-500 tabular">
                        {activeFt ? `${otherRoles.filter((r) => evaluates.has(pair(activeFt.key, r.key))).length} de ${otherRoles.length} roles` : ''}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-3">
                      {otherRoles.length > 8 && <SearchBox value={roleQuery} onChange={setRoleQuery} label="Buscar rol" />}
                      <div className="flex gap-3 text-sm">
                        <button onClick={() => setAllShown(true)} className="font-medium text-blue-700 hover:underline">{rq ? 'Marcar los mostrados' : 'Marcar todos'}</button>
                        <button onClick={() => setAllShown(false)} className="font-medium text-slate-600 hover:underline">Quitar</button>
                      </div>
                    </div>
                  </div>
                  <ul className="grid gap-2 p-4 sm:grid-cols-2 xl:grid-cols-3">
                    {shownRoles.map((r) => {
                      const on = !!activeFt && evaluates.has(pair(activeFt.key, r.key));
                      return (
                        <li key={r.id}>
                          <button
                            type="button"
                            aria-pressed={on}
                            onClick={() => activeFt && toggle(evaluates, setEvaluates, pair(activeFt.key, r.key))}
                            className={`flex w-full items-center gap-2 rounded-md border px-3 py-2 text-left text-sm transition-colors duration-150 ${on ? 'border-blue-700 bg-blue-50 text-blue-900' : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50'}`}
                          >
                            <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors duration-150 ${on ? 'border-blue-700 bg-blue-700 text-white' : 'border-slate-300 bg-white'}`} aria-hidden>
                              {on && <Check className="h-3 w-3" strokeWidth={3} />}
                            </span>
                            <span className="min-w-0 truncate">{r.label.trim()}</span>
                          </button>
                        </li>
                      );
                    })}
                    {shownRoles.length === 0 && <li className="col-span-full py-6 text-center text-sm text-slate-500">Ningún rol coincide con la búsqueda.</li>}
                  </ul>
                </section>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
