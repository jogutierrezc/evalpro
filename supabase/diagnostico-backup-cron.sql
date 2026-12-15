-- Diagnóstico del cron de copias. Ejecutar conectado a la base «postgres» de la instancia (donde vive pg_cron):
--   docker exec -i <contenedor-db> psql -U postgres -d postgres < supabase/diagnostico-backup-cron.sql

-- 1) ¿Existe el trabajo y está activo? (si no sale ninguna fila, programar-backup-mensual.sql nunca se ejecutó aquí)
select jobid, jobname, schedule, active, database from cron.job where jobname = 'evalpro-backup-mensual';

-- 2) ¿Se ejecutó alguna vez y con qué resultado?
select d.start_time, d.status, d.return_message
  from cron.job_run_details d join cron.job j using (jobid)
 where j.jobname = 'evalpro-backup-mensual' order by d.start_time desc limit 10;

-- 3) Respuesta HTTP de la función (200 = llegó; 401 = BACKUP_CRON_SECRET distinto; 404 = función/URL mal; null = no conectó)
select created, status_code, error_msg, left(content, 200) as respuesta from net._http_response order by created desc limit 10;
