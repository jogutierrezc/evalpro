-- Por qué una persona no le aparece a sus evaluadores. Solo lee.
-- Cambie el correo en la primera línea de la consulta para revisar otro caso.
-- Devuelve una fila por jefe; la columna "diagnostico" indica el primer requisito que falla.

with buscado as (
  select lower('auxiliar.causacion@udes.edu.co') as correo
), persona as (
  select u.* from public.users u, buscado b where lower(trim(u.email)) = b.correo
), periodo as (
  select id from public.evaluation_periods
  where is_active is distinct from false and current_date between start_date and end_date
  limit 1
), vinculos as (
  select user_id, manager_id from public.user_managers
  union
  select id, manager_id from public.users where manager_id is not null
), datos as (
  select
    c.id as colaborador_id, c.full_name as colaborador, c.role as rol_colaborador,
    j.id as jefe_id, j.full_name as jefe, j.role as rol_jefe,
    (select count(*) from persona) as cuentas_con_ese_correo,
    (select id from periodo) as periodo_id,
    (not exists (select 1 from public.period_collaborators pc
                  where pc.period_id = (select id from periodo) and pc.is_active)
     or exists (select 1 from public.period_collaborators pc
                 where pc.period_id = (select id from periodo) and pc.is_active
                   and pc.user_id = c.id)) as en_periodo,
    (select string_agg(distinct f.form_type_key, '; ')
       from public.form_type_relations f
      where f.evaluator_role_key = j.role and f.evaluated_role_key = c.role) as formularios_por_rol,
    (select string_agg(distinct t.name, '; ')
       from public.form_type_relations f
       join public.evaluation_period_form_types p
         on p.form_type_key = f.form_type_key and p.period_id = (select id from periodo)
       join public.evaluation_templates t on t.type = f.form_type_key and t.is_active
      where f.evaluator_role_key = j.role and f.evaluated_role_key = c.role) as examenes_que_deberia_ver,
    (select string_agg(t.name || ' (' || e.status || ')', '; ')
       from public.evaluations e
       join public.evaluation_templates t on t.id = e.template_id
      where e.evaluator_id = j.id and e.evaluated_id = c.id
        and e.period_id = (select id from periodo)) as evaluaciones_ya_creadas
  from persona c
  left join vinculos v on v.user_id = c.id
  left join public.users j on j.id = v.manager_id
)
select
  colaborador, rol_colaborador, jefe, rol_jefe, cuentas_con_ese_correo,
  en_periodo, formularios_por_rol, examenes_que_deberia_ver, evaluaciones_ya_creadas,
  case
    when jefe_id is null then 'No tiene jefes guardados'
    when periodo_id is null then 'No hay un periodo activo hoy'
    when not en_periodo then 'No esta asignada al periodo'
    when rol_jefe = rol_colaborador then 'Jefe y colaborador tienen el mismo rol'
    when formularios_por_rol is null then 'Ningun tipo de formulario permite que el rol del jefe evalue este rol'
    when examenes_que_deberia_ver is null then 'El formulario no esta en el periodo o no tiene plantilla activa'
    when evaluaciones_ya_creadas is not null then 'Ya tiene evaluacion creada: revisar pendientes y completadas del jefe'
    else 'Configuracion correcta: debe verla en Inicio'
  end as diagnostico
from datos
order by jefe;
