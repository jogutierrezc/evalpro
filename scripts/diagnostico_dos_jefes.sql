-- Diagnóstico: colaboradores con dos jefes que no aparecen a alguno de los evaluadores.
-- Ejecutar en el editor SQL de Supabase. Solo lee, no modifica datos.
-- El editor muestra el resultado de la última consulta: seleccione y ejecute A y B por separado.
--
-- Cómo leer los resultados:
--   A) formularios_permitidos vacío  -> falta la relación de roles (Administración > Tipos de Formularios).
--   A) en_periodo = false            -> la persona no está asignada al período.
--   B) aparece y debería tener 2 jefes -> el segundo vínculo no se guardó: editar el usuario y agregarlo.
--   Todo correcto en A y aun así no aparece -> puede ser la aplicación; anotar ese caso.


-- A) Colaboradores con 2 o más jefes: qué pasa con cada jefe
with vinculos as (
  select user_id, manager_id from public.user_managers
  union
  select id, manager_id from public.users where manager_id is not null
), periodo as (
  select id from public.evaluation_periods
  where is_active is distinct from false and current_date between start_date and end_date
  limit 1
)
select
  c.full_name as colaborador, c.role as rol_colaborador,
  j.full_name as jefe,        j.role as rol_jefe,
  (select string_agg(distinct f.form_type_key, ', ')
     from public.form_type_relations f
     join public.evaluation_period_form_types p
       on p.form_type_key = f.form_type_key and p.period_id = (select id from periodo)
    where f.evaluator_role_key = j.role and f.evaluated_role_key = c.role
      and j.role <> c.role) as formularios_permitidos,
  (not exists (select 1 from public.period_collaborators pc
                where pc.period_id = (select id from periodo) and pc.is_active)
   or exists (select 1 from public.period_collaborators pc
               where pc.period_id = (select id from periodo) and pc.is_active
                 and pc.user_id = c.id)) as en_periodo
from vinculos v
join public.users c on c.id = v.user_id
join public.users j on j.id = v.manager_id
where v.user_id in (select user_id from vinculos group by user_id having count(*) > 1)
order by 1, 3;


-- B) Personas con 2 o más oficinas pero menos de 2 jefes guardados
with vinculos as (
  select user_id, manager_id from public.user_managers
  union
  select id, manager_id from public.users where manager_id is not null
)
select
  c.identification, c.full_name,
  count(distinct co.office_id) as oficinas,
  count(distinct v.manager_id) as jefes
from public.users c
join public.collaborator_offices co on co.collaborator_id = c.id
left join vinculos v on v.user_id = c.id
group by c.id, c.identification, c.full_name
having count(distinct co.office_id) > 1 and count(distinct v.manager_id) < 2
order by c.full_name;
