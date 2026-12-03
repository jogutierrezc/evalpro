-- Plantilla del acta por campus (trazabilidad ISO 9001): BUC = GED-FT-032-BUC, VAL = GED-FT-004-VAL, CUC = GED-FT-004-CUC.
alter table public.feedback_actas
  add column if not exists plantilla text not null default 'BUC' check (plantilla in ('BUC', 'VAL', 'CUC'));

-- Las actas existentes ya usaban el formato de Bucaramanga (default).

-- Actas aún sin firmas: toman la plantilla del campus de la persona evaluadora (las firmadas no se tocan: su huella incluye la plantilla).
update public.feedback_actas a
set plantilla = case
  when translate(lower(u.campus), 'áéíóú', 'aeiou') like '%valledupar%' then 'VAL'
  when translate(lower(u.campus), 'áéíóú', 'aeiou') like '%cucuta%' then 'CUC'
  else 'BUC' end
from public.users u
where u.id = a.evaluator_id
  and a.evaluator_signed_at is null and a.evaluated_signed_at is null;
