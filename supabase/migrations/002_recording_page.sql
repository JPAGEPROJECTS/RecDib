-- RecDib: página del cuaderno en la que se hizo cada grabación.
-- Ejecútalo una vez en el SQL Editor de Supabase (no toca datos existentes).
alter table public.recdib_recordings add column if not exists page integer;

-- Que la API (PostgREST) vea la columna nueva sin esperar.
notify pgrst, 'reload schema';
