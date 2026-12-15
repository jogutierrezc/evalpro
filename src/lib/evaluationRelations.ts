// Emparejamiento evaluador → evaluado, único para toda la app.
//
// Una persona aparece como candidata a ser evaluada solo si cumple LAS DOS condiciones:
//   1) Relación de roles: su rol es uno de los que el rol del evaluador evalúa en ese formulario (form_type_relations;
//      el evaluador se reconoce por role_id o por clave/etiqueta normalizada).
//   2) Relación de jefatura: el evaluador es su jefe inmediato (users.manager_id o la tabla user_managers).
//   Si el periodo tiene personas asignadas (period_collaborators), además debe estar entre ellas.
// Una relación con el mismo rol en ambos lados es autoevaluación; nunca habilita evaluar a otras personas.
import { supabase, User } from './supabase';

export interface RoleRow { id?: string; key: string; label?: string }
export interface RelationRow {
  form_type_key: string;
  evaluator_role_key: string;
  evaluated_role_key: string;
  evaluator_role_id?: string | null;
  evaluated_role_id?: string | null;
}

const strip = (s: any) =>
  (s ?? '').toString().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w\s-]/g, '').trim();

/** "Líder de Proceso", "lider_proceso" y "lider-proceso" dan la misma clave. */
export const normKey = (s: any) => strip(s).replace(/[\s_-]+/g, '_');

export interface RoleIdentity { ids: Set<string>; keys: Set<string> }

/**
 * Todas las formas en que se puede nombrar un rol (id, clave y etiqueta), a partir de una o varias referencias.
 * La etiqueta solo cuenta si es única entre los roles: «Vicerrector» repetido en dos sedes no debe mezclarlas.
 */
export function roleIdentity(roles: RoleRow[], refs: { id?: string | null; name?: string | null }[]): RoleIdentity {
  const ids = new Set<string>();
  const keys = new Set<string>();
  const labelIsUnique = (entry: RoleRow) => {
    const l = normKey(entry.label);
    if (!l) return false;
    return !roles.some((r) => r !== entry && (normKey(r.label) === l || normKey(r.key) === l));
  };
  for (const ref of refs) {
    if (ref.id) ids.add(ref.id);
    if (ref.name) keys.add(normKey(ref.name));
    // Por id manda el id; si no hay id, por clave exacta y solo al final por etiqueta única.
    const entry =
      roles.find((r) => ref.id && r.id === ref.id) ||
      roles.find((r) => ref.name && normKey(r.key) === normKey(ref.name)) ||
      roles.find((r) => ref.name && normKey(r.label) === normKey(ref.name) && labelIsUnique(r));
    if (entry) {
      if (entry.id) ids.add(entry.id);
      keys.add(normKey(entry.key));
      if (entry.label && labelIsUnique(entry)) keys.add(normKey(entry.label));
    }
  }
  return { ids, keys };
}

/**
 * Identidad del rol de una persona. users.role manda: role_id puede estar desactualizado y, si se suman los dos,
 * la persona queda con DOS roles. role_id solo se usa cuando users.role no corresponde a ningún rol conocido.
 */
export function userRoleIdentity(roles: RoleRow[], u: Pick<User, 'role' | 'role_id'>): RoleIdentity {
  const name = normKey(u.role);
  const known = name
    ? roles.find((r) => normKey(r.key) === name) ?? roles.find((r) => normKey(r.label) === name)
    : undefined;
  return roleIdentity(roles, [known ? { id: known.id, name: known.key } : { id: u.role_id, name: u.role }]);
}

// Con id en ambos lados decide el id (no se mezclan roles de otra sede aunque se parezcan); sin id, la clave normalizada.
const matches = (identity: RoleIdentity, id?: string | null, key?: string | null) =>
  id ? identity.ids.has(id) : !!key && identity.keys.has(normKey(key));

export const isSelfRelation = (r: RelationRow) =>
  (!!r.evaluator_role_id && r.evaluator_role_id === r.evaluated_role_id) || normKey(r.evaluator_role_key) === normKey(r.evaluated_role_key);

/** Relaciones donde el usuario es evaluador. */
export const relationsAsEvaluator = (rels: RelationRow[], me: RoleIdentity) =>
  rels.filter((r) => matches(me, r.evaluator_role_id, r.evaluator_role_key));

/** Devuelve un predicado: ¿este usuario tiene alguno de los roles evaluados por las relaciones dadas? */
export function evaluatedMatcher(roles: RoleRow[], evalRels: RelationRow[]) {
  const identity = roleIdentity(roles, evalRels.map((r) => ({ id: r.evaluated_role_id, name: r.evaluated_role_key })));
  return (u: Pick<User, 'role' | 'role_id'>) => {
    const theirs = userRoleIdentity(roles, u);
    return [...theirs.ids].some((id) => identity.ids.has(id)) || [...theirs.keys].some((k) => identity.keys.has(k));
  };
}

export interface CandidatePool { users: User[]; managedIds: Set<string> }

/** Reúne una sola vez a las personas que tienen al evaluador como jefe inmediato. */
export async function loadCandidatePool(me: User, periodId?: string | null): Promise<CandidatePool> {
  // Jefatura: user_managers es la fuente real (como en la pantalla Usuarios); users.manager_id solo vale para
  // quien no tiene ninguna fila en user_managers, así un manager_id desfasado no muestra a quien ya no dirige.
  const [{ data: um }, { data: dm }] = await Promise.all([
    supabase.from('user_managers').select('user_id').eq('manager_id', me.id),
    supabase.from('users').select('id').eq('manager_id', me.id),
  ]);
  const viaTable = new Set<string>((um || []).map((r: any) => r.user_id));
  const legacy = (dm || []).map((r: any) => r.id).filter((id: string) => !viaTable.has(id));
  const withOwnTable = new Set<string>();
  for (let i = 0; i < legacy.length; i += 200) {
    const { data } = await supabase.from('user_managers').select('user_id').in('user_id', legacy.slice(i, i + 200));
    (data || []).forEach((r: any) => withOwnTable.add(r.user_id));
  }
  const managedIds = new Set<string>([...viaTable, ...legacy.filter((id: string) => !withOwnTable.has(id))].filter((id) => id && id !== me.id));

  const ids = [...managedIds];
  let users: User[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await supabase.from('users').select('*').in('id', ids.slice(i, i + 200));
    users.push(...((data as User[]) || []));
  }

  if (periodId && users.length > 0) {
    // No traer la lista completa del periodo: la API corta cada respuesta (1000 filas) y dejaría gente por fuera.
    const { count } = await supabase.from('period_collaborators')
      .select('user_id', { count: 'exact', head: true }).eq('period_id', periodId).eq('is_active', true);
    if (count) {
      const inPeriod = new Set<string>();
      for (let i = 0; i < ids.length; i += 200) {
        const { data: pc } = await supabase.from('period_collaborators')
          .select('user_id').eq('period_id', periodId).eq('is_active', true).in('user_id', ids.slice(i, i + 200));
        (pc || []).forEach((r: any) => inPeriod.add(r.user_id));
      }
      users = users.filter((u) => inPeriod.has(u.id));
    }
  }
  return { users, managedIds };
}

export interface TemplateAccess { canSelf: boolean; candidates: User[] }

/** Autoevaluación y candidatos para un tipo de formulario, a partir de TODAS sus relaciones. */
export function resolveTemplateAccess(args: {
  roles: RoleRow[];
  me: User;
  formTypeRels: RelationRow[];
  pool: CandidatePool;
  /** form_types.roles: solo se usa como respaldo cuando el tipo no tiene ninguna relación configurada */
  legacyRoles?: string[] | null;
}): TemplateAccess {
  const { roles, me, formTypeRels, pool, legacyRoles } = args;
  const myIdentity = userRoleIdentity(roles, me);
  const mine = relationsAsEvaluator(formTypeRels, myIdentity);

  let canSelf = mine.some(isSelfRelation);
  if (!canSelf && formTypeRels.length === 0 && legacyRoles?.length) {
    canSelf = legacyRoles.some((r) => myIdentity.keys.has(normKey(r)));
  }

  const evalRels = mine.filter((r) => !isSelfRelation(r));
  if (evalRels.length === 0) return { canSelf, candidates: [] };

  const isTarget = evaluatedMatcher(roles, evalRels);
  const candidates = pool.users.filter((u) => isTarget(u));
  candidates.sort((a, b) => (a.full_name || '').localeCompare(b.full_name || ''));
  return { canSelf, candidates };
}
