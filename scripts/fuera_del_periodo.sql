-- Quiénes tienen jefe y no están en el período activo. Seleccione y ejecute cada consulta por separado.
-- Las consultas 1 y 2 solo leen. La 3 modifica datos y está comentada.

-- 1) Resumen
with periodo as (
  select id from public.evaluation_periods
  where is_active is distinct from false and current_date between start_date and end_date
  limit 1
), vinculos as (
  select user_id, manager_id from public.user_managers
  union
  select id, manager_id from public.users where manager_id is not null
), asignados as (
  select user_id, is_active from public.period_collaborators where period_id = (select id from periodo)
)
select
  (select count(*) from public.users) as total_usuarios,
  (select count(*) from asignados where is_active) as asignados_activos,
  (select count(*) from asignados where is_active is not true) as asignados_inactivos,
  (select count(distinct v.user_id) from vinculos v
    where v.user_id not in (select user_id from asignados where is_active)) as con_jefe_fuera_del_periodo;


-- 2) Lista. "deberia_evaluarse" = al menos un jefe tiene un formulario del período para su rol.
with periodo as (
  select id from public.evaluation_periods
  where is_active is distinct from false and current_date between start_date and end_date
  limit 1
), vinculos as (
  select user_id, manager_id from public.user_managers
  union
  select id, manager_id from public.users where manager_id is not null
)
select
  c.identification as cedula, c.full_name as colaborador, c.role as rol, c.campus,
  string_agg(j.full_name, '; ' order by j.full_name) as jefes,
  case when exists (select 1 from public.period_collaborators pc
                     where pc.period_id = (select id from periodo) and pc.user_id = c.id)
       then 'inactivo en el periodo' else 'no agregado' end as estado,
  bool_or(j.role <> c.role and exists (
    select 1 from public.form_type_relations f
    join public.evaluation_period_form_types p
      on p.form_type_key = f.form_type_key and p.period_id = (select id from periodo)
    where f.evaluator_role_key = j.role and f.evaluated_role_key = c.role)) as deberia_evaluarse
from vinculos v
join public.users c on c.id = v.user_id
join public.users j on j.id = v.manager_id
where not exists (select 1 from public.period_collaborators pc
                   where pc.period_id = (select id from periodo) and pc.user_id = c.id and pc.is_active)
group by c.id, c.identification, c.full_name, c.role, c.campus
order by deberia_evaluarse desc, c.full_name;


-- 3) Agregar al período a quienes deberían evaluarse y no se han agregado.
--    Revise antes la lista 2: puede haber exclusiones intencionales (ingresos recientes, retiros).
--    No reactiva a quienes están marcados como inactivos.
--
-- with periodo as (
--   select id from public.evaluation_periods
--   where is_active is distinct from false and current_date between start_date and end_date
--   limit 1
-- ), vinculos as (
--   select user_id, manager_id from public.user_managers
--   union
--   select id, manager_id from public.users where manager_id is not null
-- )
-- insert into public.period_collaborators (period_id, user_id, is_active, role_in_period)
-- select distinct (select id from periodo), c.id, true, c.role
-- from vinculos v
-- join public.users c on c.id = v.user_id
-- join public.users j on j.id = v.manager_id
-- where (select id from periodo) is not null
--   and j.role <> c.role
--   and exists (select 1 from public.form_type_relations f
--               join public.evaluation_period_form_types p
--                 on p.form_type_key = f.form_type_key and p.period_id = (select id from periodo)
--               where f.evaluator_role_key = j.role and f.evaluated_role_key = c.role)
-- on conflict (period_id, user_id) do nothing;
