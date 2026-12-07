-- Personas con 2 o más oficinas y menos de 2 jefes: una fila por persona y oficina.
-- Solo lee. Ejecutar en el editor SQL de Supabase y descargar el resultado en CSV.
--
-- jefe_actual                    -> el que está guardado hoy.
-- jefes_de_otros_en_la_oficina   -> jefes de quienes pertenecen SOLO a esa oficina (entre paréntesis, a cuántas personas).
--                                   Es una pista para revisar, no una asignación confirmada.

with vinculos as (
  select user_id, manager_id from public.user_managers
  union
  select id, manager_id from public.users where manager_id is not null
), pendientes as (
  select co.collaborator_id as user_id
  from public.collaborator_offices co
  left join vinculos v on v.user_id = co.collaborator_id
  group by co.collaborator_id
  having count(distinct co.office_id) > 1 and count(distinct v.manager_id) < 2
), una_oficina as (
  select collaborator_id as user_id
  from public.collaborator_offices
  group by collaborator_id
  having count(*) = 1
), jefes_por_oficina as (
  select co.office_id, v.manager_id, count(*) as personas
  from public.collaborator_offices co
  join una_oficina u on u.user_id = co.collaborator_id
  join vinculos v on v.user_id = co.collaborator_id
  group by co.office_id, v.manager_id
)
select
  c.identification as cedula,
  c.full_name      as colaborador,
  c.role           as rol,
  o.name           as oficina,
  (select string_agg(j.full_name, '; ' order by j.full_name)
     from vinculos v
     join public.users j on j.id = v.manager_id
    where v.user_id = c.id) as jefe_actual,
  (select string_agg(j.full_name || ' (' || x.personas || ')', '; ' order by x.personas desc)
     from jefes_por_oficina x
     join public.users j on j.id = x.manager_id
    where x.office_id = co.office_id and x.manager_id <> c.id) as jefes_de_otros_en_la_oficina
from pendientes p
join public.users c on c.id = p.user_id
join public.collaborator_offices co on co.collaborator_id = c.id
join public.offices o on o.id = co.office_id
order by c.full_name, o.name;
