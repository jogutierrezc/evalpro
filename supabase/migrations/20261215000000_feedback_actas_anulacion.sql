-- Anulación de actas de retroalimentación (transparencia del proceso).
--
-- Un acta (aunque esté firmada) puede anularse por errores o por haberse elaborado con el formato de otro campus.
-- Nada se borra: el acta anulada conserva su contenido, sus firmas y su huella, y queda marcada con quién la anuló, cuándo y por qué.
-- En su lugar se crea otra acta de la misma evaluación, sin firmas, que lleva la nota «reemplaza al acta No. X, anulada por …».
--
--   * feedback_actas.anulada_at / anulada_por / anulada_motivo : la anulación.
--   * feedback_actas.reemplaza_a / nota_reemplazo              : el acta nueva apunta a la anulada.
--   * Una evaluación puede tener varias actas, pero solo UNA vigente (índice único parcial).
--   * El trigger impide modificar o borrar un acta anulada y escribir esos campos desde el cliente.
--   * feedback_anular(): anula y crea el acta de reemplazo en una sola transacción. La puede ejecutar la persona
--     evaluadora o un administrador. Borra los códigos OTP y enlaces de firma pendientes del acta anulada.
-- Idempotente. Ejecutar en el SQL Editor de la instancia de EvalPro.

alter table public.feedback_actas
  add column if not exists anulada_at timestamptz,
  add column if not exists anulada_por uuid references public.users(id) on delete set null,
  add column if not exists anulada_motivo text,
  add column if not exists reemplaza_a uuid references public.feedback_actas(id) on delete set null,
  add column if not exists nota_reemplazo text;

-- Una acta vigente por evaluación (antes: UNIQUE(evaluation_id), que impedía rehacer un acta).
do $$
declare c record;
begin
  for c in
    select con.conname
      from pg_constraint con
     where con.conrelid = 'public.feedback_actas'::regclass
       and con.contype = 'u'
       and (select array_agg(a.attname::text) from pg_attribute a where a.attrelid = con.conrelid and a.attnum = any (con.conkey)) = array['evaluation_id']
  loop
    execute format('alter table public.feedback_actas drop constraint %I', c.conname);
  end loop;
end $$;

create unique index if not exists uq_feedback_actas_evaluacion_vigente
  on public.feedback_actas (evaluation_id) where anulada_at is null;
create index if not exists idx_feedback_actas_evaluacion on public.feedback_actas (evaluation_id);

-- Integridad (reemplaza a la versión de 20261115): además, una acta firmada no cambia de plantilla y la anulación solo la escribe la función.
create or replace function public.feedback_actas_guard()
returns trigger
language plpgsql
as $$
declare
  privileged boolean := coalesce(auth.role(), '') = 'service_role'
                        or coalesce(current_setting('app.sig_write', true), '') = '1';
begin
  if TG_OP = 'DELETE' then
    if OLD.anulada_at is not null then
      raise exception 'No se puede eliminar un acta anulada: queda como constancia';
    end if;
    if (OLD.evaluator_signed_at is not null or OLD.evaluated_signed_at is not null) then
      raise exception 'No se puede eliminar un acta firmada';
    end if;
    return OLD;
  end if;

  if TG_OP = 'INSERT' then
    if not privileged and (NEW.evaluator_signed_at is not null or NEW.evaluator_sign_id is not null
        or NEW.evaluated_signed_at is not null or NEW.evaluated_sign_id is not null or NEW.content_hash is not null) then
      raise exception 'Las firmas solo se registran con verificación OTP';
    end if;
    if not privileged and (NEW.anulada_at is not null or NEW.anulada_por is not null or NEW.anulada_motivo is not null
        or NEW.reemplaza_a is not null or NEW.nota_reemplazo is not null) then
      raise exception 'Las actas de reemplazo solo se crean anulando el acta anterior';
    end if;
    return NEW;
  end if;

  -- UPDATE
  if OLD.anulada_at is not null then
    raise exception 'Acta anulada: no se puede modificar';
  end if;

  if NEW.evaluation_id <> OLD.evaluation_id or NEW.evaluator_id <> OLD.evaluator_id or NEW.evaluated_id <> OLD.evaluated_id then
    raise exception 'No se puede cambiar la evaluación ni las personas del acta';
  end if;

  if not privileged and (
       NEW.anulada_at     is distinct from OLD.anulada_at
    or NEW.anulada_por    is distinct from OLD.anulada_por
    or NEW.anulada_motivo is distinct from OLD.anulada_motivo
    or NEW.reemplaza_a    is distinct from OLD.reemplaza_a
    or NEW.nota_reemplazo is distinct from OLD.nota_reemplazo) then
    raise exception 'La anulación solo se registra con la función de anular acta';
  end if;

  if not privileged and (
       NEW.evaluator_signed_at is distinct from OLD.evaluator_signed_at
    or NEW.evaluator_sign_id   is distinct from OLD.evaluator_sign_id
    or NEW.evaluated_signed_at is distinct from OLD.evaluated_signed_at
    or NEW.evaluated_sign_id   is distinct from OLD.evaluated_sign_id
    or NEW.content_hash        is distinct from OLD.content_hash) then
    raise exception 'Las firmas solo se registran con verificación OTP';
  end if;

  if (OLD.evaluator_signed_at is not null or OLD.evaluated_signed_at is not null) and (
       (OLD.oficina, OLD.plantilla, OLD.numero, OLD.fecha, OLD.lugar, OLD.hora_inicio, OLD.hora_fin, OLD.objetivo, OLD.asistentes, OLD.tipo,
        OLD.seguimiento, OLD.agenda, OLD.desarrollo, OLD.convocatoria, OLD.compromisos, OLD.anexo, OLD.transcriptor, OLD.resultados)
       is distinct from
       (NEW.oficina, NEW.plantilla, NEW.numero, NEW.fecha, NEW.lugar, NEW.hora_inicio, NEW.hora_fin, NEW.objetivo, NEW.asistentes, NEW.tipo,
        NEW.seguimiento, NEW.agenda, NEW.desarrollo, NEW.convocatoria, NEW.compromisos, NEW.anexo, NEW.transcriptor, NEW.resultados)) then
    raise exception 'Acta firmada: reábrela para editarla';
  end if;

  NEW.updated_at := now();
  return NEW;
end;
$$;

-- Anula un acta con firmas y crea la de reemplazo (misma evaluación, sin firmas). Devuelve el id del acta nueva.
create or replace function public.feedback_anular(p_acta uuid, p_user uuid, p_motivo text, p_plantilla text default null)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := coalesce(auth.uid(), p_user);
  a public.feedback_actas;
  v_admin boolean;
  v_nombre text;
  v_motivo text := btrim(coalesce(p_motivo, ''));
  v_plantilla text;
  v_year int;
  v_count int;
  v_new uuid;
begin
  select * into a from public.feedback_actas where id = p_acta for update;
  if not found then raise exception 'Acta no encontrada'; end if;
  if a.anulada_at is not null then raise exception 'El acta ya está anulada'; end if;
  if a.evaluator_signed_at is null and a.evaluated_signed_at is null then
    raise exception 'El acta no tiene firmas: edítala directamente en lugar de anularla';
  end if;

  select u.full_name, lower(coalesce(u.role, '')) in ('admin', 'administrador', 'superadmin')
    into v_nombre, v_admin from public.users u where u.id = v_user;
  if v_nombre is null then raise exception 'Usuario no reconocido'; end if;
  if a.evaluator_id <> v_user and not coalesce(v_admin, false) then
    raise exception 'Solo la persona evaluadora o un administrador puede anular el acta';
  end if;
  if char_length(v_motivo) < 10 then raise exception 'Escribe el motivo de la anulación (mínimo 10 caracteres)'; end if;

  v_plantilla := coalesce(nullif(p_plantilla, ''), a.plantilla);
  if v_plantilla not in ('BUC', 'VAL', 'CUC') then raise exception 'Plantilla no válida'; end if;

  perform set_config('app.sig_write', '1', true);

  update public.feedback_actas
     set anulada_at = now(), anulada_por = v_user, anulada_motivo = v_motivo
   where id = a.id;
  delete from public.feedback_otps where acta_id = a.id;
  delete from public.feedback_sign_tokens where acta_id = a.id;

  -- Número consecutivo: igual que al crear un acta (cuenta también las anuladas, así el número anulado no se reutiliza).
  select coalesce((select p.year from public.evaluation_periods p where p.id = a.period_id), extract(year from now())::int) into v_year;
  select count(*) into v_count from public.feedback_actas where evaluator_id = a.evaluator_id and period_id is not distinct from a.period_id;

  insert into public.feedback_actas (
    evaluation_id, evaluator_id, evaluated_id, period_id, oficina, plantilla, numero, fecha, lugar, hora_inicio, hora_fin,
    objetivo, asistentes, tipo, seguimiento, agenda, desarrollo, convocatoria, compromisos, anexo, transcriptor, resultados,
    reemplaza_a, nota_reemplazo
  ) values (
    a.evaluation_id, a.evaluator_id, a.evaluated_id, a.period_id, a.oficina, v_plantilla,
    lpad((v_count + 1)::text, 3, '0') || '-' || v_year,
    (now() at time zone 'America/Bogota')::date, a.lugar, a.hora_inicio, a.hora_fin,
    a.objetivo, a.asistentes, a.tipo, a.seguimiento, a.agenda, a.desarrollo, a.convocatoria, a.compromisos, a.anexo, a.transcriptor, a.resultados,
    a.id,
    'Esta acta reemplaza al acta No. ' || coalesce(nullif(a.numero, ''), 's/n') || ', anulada el '
      || to_char(now() at time zone 'America/Bogota', 'DD/MM/YYYY') || ' por ' || v_nombre || ' debido a errores en su elaboración. Motivo: ' || v_motivo
  ) returning id into v_new;

  return v_new;
end;
$$;

grant execute on function public.feedback_anular(uuid, uuid, text, text) to anon, authenticated;

-- El recordatorio de retroalimentación pendiente solo mira actas vigentes (una anulada no cuenta como acta hecha).
do $$
declare
  def text;
begin
  if to_regprocedure('public.mail_audience_retro(uuid,text,uuid,text)') is null then
    raise notice 'mail_audience_retro no existe: omito el ajuste del recordatorio.';
    return;
  end if;
  select pg_get_functiondef('public.mail_audience_retro(uuid,text,uuid,text)'::regprocedure) into def;
  if def like '%a.anulada_at is null%' then return; end if;
  def := replace(def, 'left join public.feedback_actas a on a.evaluation_id = e.id', 'left join public.feedback_actas a on a.evaluation_id = e.id and a.anulada_at is null');
  execute def;
end $$;
