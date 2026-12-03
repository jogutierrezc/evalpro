-- Rol «Sistemas» y módulo de copias de seguridad (base de datos + storage).
-- Todo se opera desde la Edge Function «backups» (service role); el navegador no toca estas tablas ni el bucket.

-- 0) Comprobación: esta migración es para la base de EvalPro (con public.users). Si falla aquí, el SQL Editor está en otra instancia.
do $$
begin
  if to_regclass('public.users') is null then
    raise exception 'public.users no existe: estás en una instancia de Supabase que no es la de EvalPro.';
  end if;
end $$;

-- 1) Rol especial: solo ve el módulo de copias (lo impone la Edge Function y la interfaz).
-- Si la tabla roles no existe en esta base, se omite y se avisa; el rol se crea luego desde Administración → Roles (clave «sistemas»).
do $$
begin
  if to_regclass('public.roles') is null then
    raise notice 'public.roles no existe: crea el rol con clave sistemas desde Administración → Roles.';
  else
    insert into public.roles (key, label, description)
    select 'sistemas', 'Sistemas', 'Genera y descarga las copias de seguridad del sistema. No accede a evaluaciones ni a otros módulos.'
    where not exists (select 1 from public.roles where key = 'sistemas');
  end if;
end $$;

-- 2) Registro de copias.
create table if not exists public.system_backups (
  id uuid primary key default gen_random_uuid(),
  tipo text not null check (tipo in ('mensual', 'manual')),
  estado text not null default 'en_curso' check (estado in ('en_curso', 'ok', 'error')),
  iniciado_en timestamptz not null default now(),
  terminado_en timestamptz,
  creado_por uuid references public.users(id) on delete set null,
  archivo text,                      -- prefijo en el bucket «backups»; las partes llevan .part001, .part002…
  partes int not null default 0,
  bytes bigint not null default 0,   -- tamaño del .zip completo
  sha256 text,                       -- huella del .zip completo (se verifica al descargar)
  tablas int not null default 0,
  filas bigint not null default 0,
  archivos int not null default 0,   -- objetos de storage incluidos
  bytes_archivos bigint not null default 0,
  progreso jsonb not null default '{}'::jsonb,
  error text
);
create index if not exists system_backups_iniciado_idx on public.system_backups (iniciado_en desc);

-- 3) Bitácora: quién generó, descargó o recibió una copia automática.
create table if not exists public.system_backup_log (
  id bigserial primary key,
  backup_id uuid references public.system_backups(id) on delete set null,
  accion text not null,              -- crear, programada, descargar, depurar
  actor uuid references public.users(id) on delete set null,
  detalle jsonb not null default '{}'::jsonb,
  creado_en timestamptz not null default now()
);

-- Sin políticas: nadie con clave anon o de sesión lee ni escribe; solo la Edge Function con service role.
alter table public.system_backups enable row level security;
alter table public.system_backup_log enable row level security;
revoke all on public.system_backups, public.system_backup_log from anon, authenticated;
revoke all on sequence public.system_backup_log_id_seq from anon, authenticated;

-- 4) Bucket privado. El tamaño por objeto lo limita el servicio de storage (por defecto 50 MB): la función parte la copia en trozos.
insert into storage.buckets (id, name, public)
values ('backups', 'backups', false)
on conflict (id) do update set public = false;
