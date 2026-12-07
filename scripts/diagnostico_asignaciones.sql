-- Diagnóstico de asignaciones evaluador → evaluado. Ejecutar en el editor SQL de Supabase.
-- Las consultas 1 y 2 solo leen. La 3 modifica datos y está comentada.

-- 1) Personas cuyo role_id no corresponde a su rol (o está vacío)
select u.identification, u.full_name, u.role as rol, r.key as rol_segun_role_id
from public.users u
left join public.roles r on r.id = u.role_id
where r.key is distinct from u.role
order by u.full_name;

-- 2) Evaluaciones a terceros ya creadas que no cumplen la regla (jefatura + relación de roles del formulario)
with revisadas as (
  select
    e.id, e.status, e.created_at, t.name as formulario, t.type as tipo,
    ev.full_name as evaluador, ev.role as rol_evaluador,
    ed.full_name as evaluado,  ed.role as rol_evaluado,
    (ed.manager_id is not distinct from e.evaluator_id
      or exists (select 1 from public.user_managers m
                 where m.user_id = e.evaluated_id and m.manager_id = e.evaluator_id)) as es_su_jefe,
    exists (select 1 from public.form_type_relations f
            where f.form_type_key = t.type
              and f.evaluator_role_key = ev.role
              and f.evaluated_role_key = ed.role) as roles_permitidos
  from public.evaluations e
  join public.evaluation_templates t on t.id = e.template_id
  join public.users ev on ev.id = e.evaluator_id
  join public.users ed on ed.id = e.evaluated_id
  where e.evaluator_id <> e.evaluated_id
)
select * from revisadas
where not es_su_jefe or not roles_permitidos
order by evaluador, evaluado;

-- 3) Corregir role_id a partir del rol. Revisar antes el resultado de la consulta 1.
-- update public.users u
-- set role_id = r.id
-- from public.roles r
-- where r.key = u.role and u.role_id is distinct from r.id;
