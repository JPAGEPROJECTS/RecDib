-- RecDib: esquema de Supabase. Ejecútalo una vez en el SQL Editor del proyecto.
-- Todo lleva el prefijo recdib_ (o recdib-) para convivir con otras apps en el
-- mismo proyecto sin tocar sus tablas, funciones, políticas ni buckets.

-- ───────────── Notas ─────────────
create table if not exists public.recdib_notes (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null default auth.uid() references auth.users on delete cascade,
  title             text not null default 'Sin título',
  content           jsonb not null default '{"v":1,"strokes":[]}'::jsonb,
  -- Se incrementa en cada guardado. El cliente guarda con
  -- "update … where id = X and version = <la que cargó>": si otro dispositivo
  -- guardó antes, no se actualiza ninguna fila y la app avisa del conflicto.
  version           integer not null default 1,
  updated_by_device text,
  updated_by_label  text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create index if not exists recdib_notes_user_updated_idx on public.recdib_notes (user_id, updated_at desc);

-- La hora la pone el servidor, para no depender del reloj de cada dispositivo.
create or replace function public.recdib_notes_touch() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists recdib_notes_touch on public.recdib_notes;
create trigger recdib_notes_touch before update on public.recdib_notes
  for each row execute function public.recdib_notes_touch();

alter table public.recdib_notes enable row level security;

drop policy if exists "recdib_notes: own rows" on public.recdib_notes;
create policy "recdib_notes: own rows" on public.recdib_notes
  for all using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ───────────── Grabaciones ─────────────
create table if not exists public.recdib_recordings (
  id           uuid primary key default gen_random_uuid(),
  note_id      uuid not null references public.recdib_notes on delete cascade,
  user_id      uuid not null default auth.uid() references auth.users on delete cascade,
  storage_path text not null,
  -- Formato real con el que se grabó (p. ej. "audio/webm;codecs=opus" en
  -- Chrome/Android o "audio/mp4" en Safari/iPhone), para reproducirlo bien.
  mime_type    text not null,
  duration_ms  integer,
  device_label text,
  -- Página del cuaderno visible al empezar a grabar (null en modo lienzo).
  page         integer,
  created_at   timestamptz not null default now()
);

-- Para bases creadas antes de añadir la columna.
alter table public.recdib_recordings add column if not exists page integer;

create index if not exists recdib_recordings_note_idx on public.recdib_recordings (note_id, created_at);

alter table public.recdib_recordings enable row level security;

drop policy if exists "recdib_recordings: own rows" on public.recdib_recordings;
create policy "recdib_recordings: own rows" on public.recdib_recordings
  for all using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ───────────── Storage: bucket privado "recdib-recordings" ─────────────
-- Cada usuario escribe en su carpeta: <user_id>/<note_id>/<recording_id>.<ext>
insert into storage.buckets (id, name, public)
values ('recdib-recordings', 'recdib-recordings', false)
on conflict (id) do nothing;

drop policy if exists "recdib-recordings bucket: own folder read" on storage.objects;
create policy "recdib-recordings bucket: own folder read" on storage.objects
  for select using (bucket_id = 'recdib-recordings' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "recdib-recordings bucket: own folder insert" on storage.objects;
create policy "recdib-recordings bucket: own folder insert" on storage.objects
  for insert with check (bucket_id = 'recdib-recordings' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "recdib-recordings bucket: own folder delete" on storage.objects;
create policy "recdib-recordings bucket: own folder delete" on storage.objects
  for delete using (bucket_id = 'recdib-recordings' and (storage.foldername(name))[1] = auth.uid()::text);

-- ───────────── Realtime ─────────────
-- Permite avisar en vivo cuando otra sesión guarda la nota abierta.
do $$
begin
  alter publication supabase_realtime add table public.recdib_notes;
exception when duplicate_object then null;
end $$;

-- ───────────── Grupos y colores ─────────────create table if not exists public.recdib_groups (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users on delete cascade,
  name       text not null default 'Grupo',
  color      text,
  created_at timestamptz not null default now()
);

create index if not exists recdib_groups_user_idx on public.recdib_groups (user_id, created_at);

alter table public.recdib_groups enable row level security;

drop policy if exists "recdib_groups: own rows" on public.recdib_groups;
create policy "recdib_groups: own rows" on public.recdib_groups
  for all using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Grupo y color de cada nota. Al borrar un grupo, sus notas quedan "sin grupo".
alter table public.recdib_notes add column if not exists group_id uuid references public.recdib_groups (id) on delete set null;
alter table public.recdib_notes add column if not exists color text;

create index if not exists recdib_notes_group_idx on public.recdib_notes (user_id, group_id);
