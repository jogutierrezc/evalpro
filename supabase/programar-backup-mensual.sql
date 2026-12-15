-- Programa la copia de seguridad mensual de EvalPro con pg_cron + pg_net.
-- NO es una migración: lleva secretos. Cópiala al SQL Editor de la instancia correcta
-- (la del proyecto, no otra de las 7 que hay en el servidor), reemplaza los tres valores marcados y ejecútala una vez.
--
-- IMPORTANTE: pg_cron solo programa desde la base que indica cron.database_name (en este servidor, «postgres», no «evalpro»).
-- Por eso este archivo NO se ejecuta en el SQL Editor de «evalpro». El trabajo solo hace una llamada HTTP a la función, así que no
-- necesita la base de EvalPro: ejecútalo conectado a «postgres», p. ej. en el servidor:
--   docker exec -i <contenedor-db-de-esta-instancia> psql -U postgres -d postgres < programar-backup-mensual.sql
-- (si prefieres no usar pg_cron, hay una alternativa con crontab del servidor al final del archivo).
--
-- Antes:
--   1. Desplegar la función:  CONTENEDOR=supabase-edge-functions-igzwb7zrr2rv7r9etq0hah43 bash supabase/subir-funcion.sh backups
--   2. Definir BACKUP_CRON_SECRET en las variables del contenedor de funciones (un texto largo al azar, p. ej. `openssl rand -hex 32`)
--      y reiniciarlo. Usa exactamente el mismo valor abajo.
--   3. Que existan las extensiones pg_cron y pg_net (Dashboard → Database → Extensions).
--
-- Cuándo corre: día 1 de cada mes a las 2:00 a. m. de Colombia (= 07:00 UTC); si falla, reintenta los días 2 a 5 (máx. 3 fallos). La función responde al instante y sigue en segundo plano.
-- Para quitarla:  select cron.unschedule('evalpro-backup-mensual');

create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('evalpro-backup-mensual')
where exists (select 1 from cron.job where jobname = 'evalpro-backup-mensual');

select cron.schedule(
  'evalpro-backup-mensual',
  '0 7 1-5 * *',   -- días 1 a 5: la función es idempotente (si ya hay copia del mes no hace nada) y así reintenta si falla
  $job$
  select net.http_post(
    url := 'http://supabase-kong:8000/functions/v1/backups',          -- URL interna de Kong en esa instancia (cámbiala si el nombre difiere)
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', 'REEMPLAZAR_CON_ANON_KEY',
      'Authorization', 'Bearer REEMPLAZAR_CON_ANON_KEY',
      'x-cron-secret', 'REEMPLAZAR_CON_BACKUP_CRON_SECRET'
    ),
    body := '{"action":"cron"}'::jsonb,
    timeout_milliseconds := 15000
  );
  $job$
);

-- Comprobar que quedó programada y ver las últimas respuestas:
--   select jobid, jobname, schedule, active from cron.job where jobname = 'evalpro-backup-mensual';
--   select * from net._http_response order by created desc limit 5;

-- ---------------------------------------------------------------------------------------------------------------------------
-- Alternativa sin pg_cron: crontab del servidor (crontab -e). Mismo horario, 2:00 a. m. de Colombia = 07:00 UTC:
--   0 7 1 * * curl -fsS -X POST 'https://planeacion.udes.edu.co/3/functions/v1/backups' -H 'Content-Type: application/json' \
--     -H 'apikey: <ANON_KEY>' -H 'Authorization: Bearer <ANON_KEY>' -H 'x-cron-secret: <BACKUP_CRON_SECRET>' -d '{"action":"cron"}' >> /var/log/evalpro-backup.log 2>&1
