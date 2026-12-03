-- RecDib: grupos de notas y color de notas y grupos.
-- Ejecútalo una vez en el SQL Editor de Supabase (no toca datos existentes).

create table if not exists public.recdib_groups (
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

-- Que la API (PostgREST) vea las columnas nuevas sin esperar.
notify pgrst, 'reload schema';
