-- Permite eliminar usuarios: las claves foráneas hacia public.users que no tienen ON DELETE bloquean el borrado.
--
-- Síntoma: «update or delete on table "users" violates foreign key constraint "<nombre>" on table "<tabla>"», tanto desde la
-- pantalla Usuarios (función admin-users) como con un DELETE directo en el SQL Editor.
--
-- Qué hace (idempotente; solo toca claves de una columna con NO ACTION / RESTRICT que apuntan a users.id):
--   * Columnas de autoría o jefatura (created_by, updated_by, generated_by, manager_id, ...): ON DELETE SET NULL.
--     Si la columna era NOT NULL se vuelve opcional: el registro se conserva aunque ya no se sepa quién lo creó.
--   * Cualquier otra (evaluator_id, evaluated_id, user_id, ...): ON DELETE CASCADE, igual que ya hace evaluations.
--     Es decir, al eliminar a una persona se van con ella sus actas de retroalimentación y datos que le pertenecen.
--
-- ANTES de ejecutar, para ver qué se va a cambiar (ejecutar solo esta consulta):
--   select c.conrelid::regclass as tabla, a.attname as columna, c.conname as restriccion,
--          case c.confdeltype when 'a' then 'NO ACTION' else 'RESTRICT' end as regla_actual
--     from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
--    where c.contype = 'f' and c.confrelid = 'public.users'::regclass and c.confdeltype in ('a', 'r')
--    order by 1, 2;
--
-- Ejecutar en la instancia de Supabase del proyecto (no en otra de las que hay en el mismo servidor).

do $$
declare
  r record;
  accion text;
  cambiadas int := 0;
begin
  for r in
    select c.conname, c.conrelid::regclass as tabla, a.attname as columna, a.attnotnull as obligatoria
      from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
      join pg_attribute ra on ra.attrelid = c.confrelid and ra.attnum = c.confkey[1]
     where c.contype = 'f'
       and c.confrelid = 'public.users'::regclass
       and array_length(c.conkey, 1) = 1
       and ra.attname = 'id'
       and c.confdeltype in ('a', 'r')
  loop
    accion := case when r.columna ~ '(_by|manager_id)$' then 'set null' else 'cascade' end;

    execute format('alter table %s drop constraint %I', r.tabla, r.conname);
    if accion = 'set null' and r.obligatoria then
      execute format('alter table %s alter column %I drop not null', r.tabla, r.columna);
    end if;
    execute format('alter table %s add constraint %I foreign key (%I) references public.users (id) on delete %s',
                   r.tabla, r.conname, r.columna, accion);

    cambiadas := cambiadas + 1;
    raise notice 'FK %.% (%): ahora ON DELETE %', r.tabla, r.columna, r.conname, upper(accion);
  end loop;

  raise notice 'Claves foráneas corregidas: %', cambiadas;
end $$;
