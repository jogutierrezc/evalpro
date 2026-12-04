import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { gsap } from 'gsap';
import { AlertCircle, Check, Edit2, Lock, Plus, Search, SlidersHorizontal, Trash2, Users, X } from 'lucide-react';
import { supabase, Role } from '../../lib/supabase';
import { normKey } from '../../lib/evaluationRelations';
import RolePermissionsPanel from './RolePermissionsPanel';

interface RoleStats { people: number; evaluates: number; evaluatedBy: number }
interface RelRow { evaluator_role_id: string | null; evaluated_role_id: string | null; evaluator_role_key: string; evaluated_role_key: string }
type FormState = { key: string; label: string; description: string };
type Notice = { kind: 'ok' | 'error'; text: string } | null;

const EMPTY_FORM: FormState = { key: '', label: '', description: '' };
const KEY_PATTERN = /^[a-z0-9_]+$/;
const GRID = 'md:grid-cols-[minmax(0,1fr)_88px_104px_104px_auto]';

async function loadAllUsersRoles() {
  const rows: { role: string | null; role_id: string | null }[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from('users').select('role,role_id').order('id').range(from, from + 999);
    if (error) throw error;
    rows.push(...((data as any[]) || []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

export default function RolesManagement() {
  const [roles, setRoles] = useState<Role[]>([]);
  const [stats, setStats] = useState<Record<string, RoleStats>>({});
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [panel, setPanel] = useState<null | { mode: 'create' } | { mode: 'edit'; role: Role }>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [keyTouched, setKeyTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [permRole, setPermRole] = useState<Role | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const labelRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const entered = useRef(false);

  useEffect(() => { loadAll(); }, []);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(t);
  }, [notice]);

  useEffect(() => { if (panel) labelRef.current?.focus(); }, [panel]);

  async function loadAll() {
    setLoading(true);
    try {
      const { data: roleRows, error } = await supabase.from('roles').select('*').order('label');
      if (error) throw error;
      const list = ((roleRows as Role[]) || []);
      setRoles(list);

      // Las cifras son de apoyo: si fallan, la lista sigue funcionando.
      const [users, relRes] = await Promise.all([
        loadAllUsersRoles().catch(() => []),
        supabase.from('form_type_relations').select('evaluator_role_id,evaluated_role_id,evaluator_role_key,evaluated_role_key'),
      ]);
      const rels = ((relRes.data as RelRow[]) || []);
      const next: Record<string, RoleStats> = {};
      for (const r of list) {
        const is = (id: string | null, key: string) => id === r.id || normKey(key) === normKey(r.key);
        const evaluated = new Set<string>();
        const evaluators = new Set<string>();
        for (const rel of rels) {
          if (is(rel.evaluator_role_id, rel.evaluator_role_key) && !is(rel.evaluated_role_id, rel.evaluated_role_key)) evaluated.add(normKey(rel.evaluated_role_key));
          if (is(rel.evaluated_role_id, rel.evaluated_role_key) && !is(rel.evaluator_role_id, rel.evaluator_role_key)) evaluators.add(normKey(rel.evaluator_role_key));
        }
        next[r.id] = {
          people: users.filter((u) => u.role_id === r.id || (!u.role_id && normKey(u.role) === normKey(r.key))).length,
          evaluates: evaluated.size,
          evaluatedBy: evaluators.size,
        };
      }
      setStats(next);
    } catch (err) {
      console.error('Error loading roles:', err);
      setNotice({ kind: 'error', text: 'No se pudieron cargar los roles. Recargue la página e intente de nuevo.' });
    } finally {
      setLoading(false);
    }
  }

  // Una sola entrada cuando la lista aparece por primera vez. No se repite al filtrar ni al guardar.
  useLayoutEffect(() => {
    if (loading || entered.current || !listRef.current) return;
    entered.current = true;
    const mm = gsap.matchMedia();
    mm.add('(prefers-reduced-motion: no-preference)', () => {
      gsap.from('[data-row]', { autoAlpha: 0, y: 8, duration: 0.4, ease: 'expo.out', stagger: 0.025, clearProps: 'transform,opacity,visibility' });
    }, listRef.current);
    return () => mm.revert();
  }, [loading]);

  const visible = useMemo(() => {
    const q = normKey(query).replace(/_/g, ' ');
    if (!q) return roles;
    return roles.filter((r) => `${normKey(r.label)} ${normKey(r.key)} ${normKey(r.description)}`.replace(/_/g, ' ').includes(q));
  }, [roles, query]);

  const totalPeople = Object.values(stats).reduce((n, s) => n + s.people, 0);

  function openCreate() {
    setConfirmId(null);
    setForm(EMPTY_FORM);
    setKeyTouched(false);
    setPanel({ mode: 'create' });
  }

  function openEdit(r: Role) {
    setConfirmId(null);
    setForm({ key: r.key, label: r.label.trim(), description: r.description || '' });
    setKeyTouched(true);
    setPanel({ mode: 'edit', role: r });
  }

  function closePanel() { setPanel(null); }

  const errors = useMemo(() => {
    const e: Partial<Record<keyof FormState, string>> = {};
    if (!panel) return e;
    if (!form.label.trim()) e.label = 'Escriba el nombre del rol.';
    if (panel.mode === 'create') {
      if (!form.key) e.key = 'La clave es obligatoria.';
      else if (!KEY_PATTERN.test(form.key)) e.key = 'Solo minúsculas, números y guion bajo.';
      else if (roles.some((r) => normKey(r.key) === normKey(form.key))) e.key = 'Ya existe un rol con esta clave.';
    }
    return e;
  }, [form, panel, roles]);

  const canSave = !!panel && Object.keys(errors).length === 0 && !saving;

  async function handleSave() {
    if (!panel || !canSave) return;
    setSaving(true);
    try {
      if (panel.mode === 'edit') {
        const { error } = await supabase.from('roles').update({ label: form.label.trim(), description: form.description.trim() }).eq('id', panel.role.id);
        if (error) throw error;
        setNotice({ kind: 'ok', text: `Rol «${form.label.trim()}» actualizado.` });
      } else {
        const { error } = await supabase.from('roles').insert([{ key: form.key, label: form.label.trim(), description: form.description.trim() }]);
        if (error) throw error;
        setNotice({ kind: 'ok', text: `Rol «${form.label.trim()}» creado. Configure sus permisos con el botón Permisos.` });
      }
      setPanel(null);
      await loadAll();
    } catch (err: any) {
      console.error('Save role error:', err);
      setNotice({ kind: 'error', text: `No se pudo guardar el rol: ${err?.message || 'error desconocido'}` });
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(r: Role) {
    setDeleting(true);
    try {
      // Las relaciones y permisos del rol quedarían huérfanos (y confunden el emparejamiento): se retiran con él.
      const rel1 = await supabase.from('form_type_relations').delete().or(`evaluator_role_id.eq.${r.id},evaluated_role_id.eq.${r.id},evaluator_role_key.eq.${r.key},evaluated_role_key.eq.${r.key}`);
      if (rel1.error) throw rel1.error;
      await supabase.from('role_permissions').delete().eq('role_key', r.key);
      const { error } = await supabase.from('roles').delete().eq('id', r.id);
      if (error) throw error;
      setConfirmId(null);
      setNotice({ kind: 'ok', text: `Rol «${r.label.trim()}» eliminado junto con sus relaciones de evaluación.` });
      await loadAll();
    } catch (err: any) {
      console.error('Delete role error:', err);
      setNotice({ kind: 'error', text: `No se pudo eliminar el rol: ${err?.message || 'error desconocido'}` });
    } finally {
      setDeleting(false);
    }
  }

  if (permRole) {
    return <RolePermissionsPanel role={permRole} allRoles={roles} onBack={() => { setPermRole(null); loadAll(); }} />;
  }

  return (
    <div>
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-slate-900">Roles</h2>
          <p className="mt-0.5 text-sm text-slate-500 tabular">
            {loading ? 'Cargando…' : `${roles.length} roles · ${totalPeople} personas asignadas`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Buscar rol"
              aria-label="Buscar rol"
              className="ui-input w-56 pl-8"
            />
          </div>
          <button onClick={openCreate} className="ui-btn-primary"><Plus className="h-4 w-4" aria-hidden /> Nuevo rol</button>
        </div>
      </div>

      {notice && (
        <div
          role="status"
          className={`animate-in mb-4 flex items-start justify-between gap-3 rounded-md border px-3 py-2 text-sm ${notice.kind === 'ok' ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-red-200 bg-red-50 text-red-800'}`}
        >
          <span className="flex items-start gap-2">
            {notice.kind === 'ok' ? <Check className="mt-0.5 h-4 w-4 shrink-0" aria-hidden /> : <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />}
            {notice.text}
          </span>
          <button onClick={() => setNotice(null)} aria-label="Cerrar aviso" className="rounded p-0.5 opacity-70 hover:opacity-100"><X className="h-4 w-4" /></button>
        </div>
      )}

      {panel && (
        <form
          onSubmit={(e) => { e.preventDefault(); handleSave(); }}
          onKeyDown={(e) => { if (e.key === 'Escape') closePanel(); }}
          className="ui-card animate-in mb-5 p-5"
          noValidate
        >
          <div className="mb-4 flex items-center justify-between">
            <h3 className="text-base font-semibold text-slate-900">{panel.mode === 'edit' ? `Editar «${panel.role.label.trim()}»` : 'Nuevo rol'}</h3>
            <button type="button" onClick={closePanel} aria-label="Cerrar formulario" className="rounded p-1 text-slate-400 hover:text-slate-700"><X className="h-4 w-4" /></button>
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <label htmlFor="role-label" className="mb-1 block text-sm font-medium text-slate-700">Nombre</label>
              <input
                id="role-label"
                ref={labelRef}
                className="ui-input"
                value={form.label}
                onChange={(e) => {
                  const label = e.target.value;
                  setForm((f) => ({ ...f, label, key: !keyTouched && panel.mode === 'create' ? normKey(label) : f.key }));
                }}
                placeholder="Ej. Vicerrector BGA"
              />
            </div>
            <div>
              <label htmlFor="role-key" className="mb-1 block text-sm font-medium text-slate-700">Clave</label>
              {panel.mode === 'edit' ? (
                <div className="flex items-center gap-2 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-600">
                  <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  <code className="font-mono text-[13px]">{form.key}</code>
                </div>
              ) : (
                <input
                  id="role-key"
                  className="ui-input font-mono"
                  value={form.key}
                  aria-invalid={!!errors.key}
                  aria-describedby="role-key-hint"
                  onChange={(e) => { setKeyTouched(true); setForm({ ...form, key: e.target.value.toLowerCase() }); }}
                  placeholder="vicerrector_bga"
                />
              )}
              <p id="role-key-hint" className={`mt-1 text-xs ${errors.key && form.key ? 'text-red-600' : 'text-slate-500'}`}>
                {errors.key && form.key
                  ? errors.key
                  : panel.mode === 'edit'
                    ? 'No se puede cambiar: las relaciones de evaluación y los permisos la usan.'
                    : 'Identificador interno. Se genera desde el nombre y no se puede cambiar después.'}
              </p>
            </div>
            <div className="md:col-span-2">
              <label htmlFor="role-desc" className="mb-1 block text-sm font-medium text-slate-700">Descripción <span className="font-normal text-slate-400">(opcional)</span></label>
              <textarea
                id="role-desc"
                rows={2}
                className="ui-input"
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                placeholder="Para qué se usa este rol"
              />
            </div>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" onClick={closePanel} className="ui-btn-secondary">Cancelar</button>
            <button type="submit" disabled={!canSave} className="ui-btn-primary">{saving ? 'Guardando…' : panel.mode === 'edit' ? 'Guardar cambios' : 'Crear rol'}</button>
          </div>
        </form>
      )}

      <div ref={listRef} className="ui-card overflow-hidden">
        <div className={`hidden gap-4 border-b border-slate-200 bg-slate-50 px-4 py-2 text-xs font-medium text-slate-500 md:grid ${GRID}`}>
          <span>Rol</span>
          <span className="text-right">Personas</span>
          <span className="text-right">Evalúa a</span>
          <span className="text-right">Evaluado por</span>
          <span className="w-[188px]" aria-hidden />
        </div>

        {loading && (
          <ul aria-busy="true" aria-label="Cargando roles">
            {Array.from({ length: 6 }).map((_, i) => (
              <li key={i} className="flex items-center gap-4 border-b border-slate-100 px-4 py-3.5 last:border-0">
                <div className="h-4 w-40 animate-pulse rounded bg-slate-100" />
                <div className="ml-auto h-4 w-24 animate-pulse rounded bg-slate-100" />
              </li>
            ))}
          </ul>
        )}

        {!loading && roles.length === 0 && (
          <div className="px-6 py-12 text-center">
            <p className="text-sm font-medium text-slate-900">Todavía no hay roles</p>
            <p className="mt-1 text-sm text-slate-500">Cree el primero para poder asignarlo a personas y definir a quién evalúa.</p>
            <button onClick={openCreate} className="ui-btn-primary mt-4"><Plus className="h-4 w-4" aria-hidden /> Nuevo rol</button>
          </div>
        )}

        {!loading && roles.length > 0 && visible.length === 0 && (
          <div className="px-6 py-10 text-center text-sm text-slate-500">
            Ningún rol coincide con «{query}». <button onClick={() => setQuery('')} className="font-medium text-blue-700 hover:underline">Quitar búsqueda</button>
          </div>
        )}

        {!loading && visible.length > 0 && (
          <ul>
            {visible.map((r) => {
              const s = stats[r.id] || { people: 0, evaluates: 0, evaluatedBy: 0 };
              const confirming = confirmId === r.id;
              const blocked = s.people > 0;
              return (
                <li key={r.id} data-row className={`border-b border-slate-100 last:border-0 ${panel?.mode === 'edit' && panel.role.id === r.id ? 'bg-blue-50/50' : ''}`}>
                  {confirming ? (
                    <div className="animate-in flex flex-wrap items-center justify-between gap-3 bg-red-50/60 px-4 py-3">
                      <p className="text-sm text-red-900">
                        ¿Eliminar «{r.label.trim()}»?
                        {(s.evaluates > 0 || s.evaluatedBy > 0) && <span className="text-red-800/80"> También se retiran sus relaciones de evaluación.</span>}
                      </p>
                      <div className="flex gap-2">
                        <button onClick={() => setConfirmId(null)} disabled={deleting} className="ui-btn-secondary">Cancelar</button>
                        <button onClick={() => handleDelete(r)} disabled={deleting} className="inline-flex items-center gap-2 rounded-md bg-red-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-red-700 disabled:opacity-60">
                          {deleting ? 'Eliminando…' : 'Eliminar rol'}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className={`grid items-center gap-x-4 gap-y-2 px-4 py-3 ${GRID}`}>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="text-sm font-medium text-slate-900">{r.label.trim()}</span>
                          <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-600">{r.key}</code>
                        </div>
                        {r.description && <p className="mt-0.5 truncate text-sm text-slate-500" title={r.description}>{r.description}</p>}
                        <p className="mt-1 flex items-center gap-1.5 text-xs text-slate-500 tabular md:hidden">
                          <Users className="h-3.5 w-3.5" aria-hidden /> {s.people} · evalúa a {s.evaluates} · evaluado por {s.evaluatedBy}
                        </p>
                      </div>
                      <span className={`hidden text-right text-sm tabular md:block ${s.people ? 'text-slate-900' : 'text-slate-400'}`}>{s.people}</span>
                      <span className={`hidden text-right text-sm tabular md:block ${s.evaluates ? 'text-slate-900' : 'text-slate-400'}`}>{s.evaluates || '—'}</span>
                      <span className={`hidden text-right text-sm tabular md:block ${s.evaluatedBy ? 'text-slate-900' : 'text-slate-400'}`}>{s.evaluatedBy || '—'}</span>
                      <div className="flex items-center justify-end gap-1">
                        <button onClick={() => setPermRole(r)} className="ui-btn-secondary !px-3 !py-1.5"><SlidersHorizontal className="h-4 w-4" aria-hidden /> Permisos</button>
                        <button onClick={() => openEdit(r)} aria-label={`Editar ${r.label.trim()}`} title="Editar" className="rounded-md p-2 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900"><Edit2 className="h-4 w-4" /></button>
                        <button
                          onClick={() => setConfirmId(r.id)}
                          disabled={blocked}
                          aria-label={`Eliminar ${r.label.trim()}`}
                          title={blocked ? `No se puede eliminar: tiene ${s.people} ${s.people === 1 ? 'persona asignada' : 'personas asignadas'}` : 'Eliminar'}
                          className="rounded-md p-2 text-slate-500 transition-colors hover:bg-red-50 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-slate-500"
                        ><Trash2 className="h-4 w-4" /></button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
