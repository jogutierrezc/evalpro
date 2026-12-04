// Emparejamiento evaluador → evaluado, único para toda la app.
//
// Regla: una relación de form_type_relations dice "el rol A evalúa al rol B" en un tipo de formulario.
//   - Un usuario es evaluador de la relación si su rol coincide con A (por role_id O por clave/etiqueta normalizada).
//   - Sus candidatos son los usuarios con rol B que sean subordinados directos suyos O estén en su campus
//     (todos los campus si el suyo es "Todas"/vacío), restringidos a period_collaborators si el periodo los tiene.
//   - Relación con el mismo rol en ambos lados = autoevaluación; nunca habilita evaluar a otras personas.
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

/** Todas las formas en que se puede nombrar un rol (id, clave y etiqueta), a partir de una o varias referencias. */
export function roleIdentity(roles: RoleRow[], refs: { id?: string | null; name?: string | null }[]): RoleIdentity {
  const ids = new Set<string>();
  const keys = new Set<string>();
  for (const ref of refs) {
    if (ref.id) ids.add(ref.id);
    if (ref.name) keys.add(normKey(ref.name));
    const entry = roles.find((r) => (ref.id && r.id === ref.id) || (ref.name && (normKey(r.key) === normKey(ref.name) || normKey(r.label) === normKey(ref.name))));
    if (entry) {
      if (entry.id) ids.add(entry.id);
      keys.add(normKey(entry.key));
      if (entry.label) keys.add(normKey(entry.label));
    }
  }
  return { ids, keys };
}

export const userRoleIdentity = (roles: RoleRow[], u: Pick<User, 'role' | 'role_id'>) =>
  roleIdentity(roles, [{ id: u.role_id, name: u.role }]);

const matches = (identity: RoleIdentity, id?: string | null, key?: string | null) =>
  (!!id && identity.ids.has(id)) || identity.keys.has(normKey(key));

export const isSelfRelation = (r: RelationRow) =>
  (!!r.evaluator_role_id && r.evaluator_role_id === r.evaluated_role_id) || normKey(r.evaluator_role_key) === normKey(r.evaluated_role_key);

/** Relaciones donde el usuario es evaluador. */
export const relationsAsEvaluator = (rels: RelationRow[], me: RoleIdentity) =>
  rels.filter((r) => matches(me, r.evaluator_role_id, r.evaluator_role_key));

/** Devuelve un predicado: ¿este usuario tiene alguno de los roles evaluados por las relaciones dadas? */
export function evaluatedMatcher(roles: RoleRow[], evalRels: RelationRow[]) {
  const identity = roleIdentity(roles, evalRels.map((r) => ({ id: r.evaluated_role_id, name: r.evaluated_role_key })));
  return (u: Pick<User, 'role' | 'role_id'>) => matches(identity, u.role_id, u.role);
}

async function pageUsers(build: (q: any) => any): Promise<User[]> {
  const rows: User[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(supabase.from('users').select('*').order('id').range(from, from + 999));
    if (error) throw error;
    rows.push(...((data as User[]) || []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

export interface CandidatePool { users: User[]; managedIds: Set<string> }

/** Reúne una sola vez el universo de candidatos del evaluador: sus subordinados directos + su campus. */
export async function loadCandidatePool(me: User, periodId?: string | null): Promise<CandidatePool> {
  const [{ data: um }, { data: dm }] = await Promise.all([
    supabase.from('user_managers').select('user_id').eq('manager_id', me.id),
    supabase.from('users').select('id').eq('manager_id', me.id),
  ]);
  const managedIds = new Set<string>([...(um || []).map((r: any) => r.user_id), ...(dm || []).map((r: any) => r.id)].filter(Boolean));

  const campus = (me as any).campus as string | undefined;
  const allCampuses = !campus || ['todas', 'todos'].includes(campus.toLowerCase());
  const campusUsers = await pageUsers((q) => (allCampuses ? q : q.eq('campus', campus)));

  const byId = new Map<string, User>(campusUsers.map((u) => [u.id, u]));
  const missing = [...managedIds].filter((id) => !byId.has(id));
  for (let i = 0; i < missing.length; i += 200) {
    const { data } = await supabase.from('users').select('*').in('id', missing.slice(i, i + 200));
    (data || []).forEach((u: any) => byId.set(u.id, u));
  }

  let users = [...byId.values()].filter((u) => u.id !== me.id);
  if (periodId) {
    const { data: pc } = await supabase.from('period_collaborators').select('user_id').eq('period_id', periodId).eq('is_active', true);
    const inPeriod = new Set((pc || []).map((r: any) => r.user_id));
    if (inPeriod.size > 0) users = users.filter((u) => inPeriod.has(u.id));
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
  // Subordinados directos primero, luego el resto del campus
  candidates.sort((a, b) => Number(pool.managedIds.has(b.id)) - Number(pool.managedIds.has(a.id)) || (a.full_name || '').localeCompare(b.full_name || ''));
  return { canSelf, candidates };
}
