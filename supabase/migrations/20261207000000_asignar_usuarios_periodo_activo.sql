-- Asignación al período activo.
--   1. Disparador: cada usuario nuevo queda asignado al período activo.
--   2. Relleno: agrega a ese período a los usuarios que hoy no están.
--   3. Verificación: resumen del resultado.
--
-- Ejecutar completo en el editor SQL de Supabase. Se puede ejecutar más de una vez.
--
-- Reglas:
--   * Período activo = el que contiene la fecha de hoy (hora de Colombia) y no está desactivado.
--   * Si el período no tiene NADIE asignado no se agrega nada: en ese caso la aplicación ya incluye a todos,
--     y agregar a una persona dejaría por fuera a las demás.
--   * No se agregan administradores.
--   * Quien está marcado como inactivo en el período sigue inactivo.

create or replace function public.periodo_activo_hoy()
returns uuid language sql stable security definer set search_path = public as $$
  select p.id from public.evaluation_periods p
   where (now() at time zone 'America/Bogota')::date between p.start_date::date and p.end_date::date
     and coalesce(p.is_active, true)
   order by p.start_date desc
   limit 1;
$$;

create or replace function public.users_asignar_periodo_activo()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_periodo uuid := public.periodo_activo_hoy();
begin
  if v_periodo is null or lower(coalesce(new.role::text, '')) = 'admin' then
    return new;
  end if;
  if not exists (select 1 from public.period_collaborators where period_id = v_periodo) then
    return new;
  end if;

  insert into public.period_collaborators (period_id, user_id, is_active, role_in_period)
  values (v_periodo, new.id, true, new.role)
  on conflict (period_id, user_id) do nothing;
  return new;
exception when others then
  -- La creación del usuario nunca debe fallar por la asignación.
  raise warning 'No se pudo asignar el usuario % al periodo: %', new.id, sqlerrm;
  return new;
end;
$$;

drop trigger if exists trg_users_asignar_periodo on public.users;
create trigger trg_users_asignar_periodo
  after insert on public.users
  for each row execute function public.users_asignar_periodo_activo();

-- Relleno de los usuarios que ya existen
insert into public.period_collaborators (period_id, user_id, is_active, role_in_period)
select public.periodo_activo_hoy(), u.id, true, u.role
  from public.users u
 where public.periodo_activo_hoy() is not null
   and lower(coalesce(u.role::text, '')) <> 'admin'
   and exists (select 1 from public.period_collaborators where period_id = public.periodo_activo_hoy())
on conflict (period_id, user_id) do nothing;

-- Verificación: "sin_asignar" debe quedar en 0.
select
  public.periodo_activo_hoy() as periodo_activo,
  count(*) filter (where pc.is_active) as asignados_activos,
  count(*) filter (where pc.id is not null and pc.is_active is not true) as inactivos,
  count(*) filter (where pc.id is null) as sin_asignar
from public.users u
left join public.period_collaborators pc
  on pc.user_id = u.id and pc.period_id = public.periodo_activo_hoy()
where lower(coalesce(u.role::text, '')) <> 'admin';
