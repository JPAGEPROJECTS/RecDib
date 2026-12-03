import { sb } from './supabase';
import { sessionId, deviceLabel } from './device';
import type { NoteContent, NoteGroup, NoteListItem, NoteMeta, NoteMode, NoteRow } from './types';

const META = 'id, title, version, updated_at, updated_by_device, updated_by_label';

export async function listNotes(): Promise<NoteMeta[]> {
  const { data, error } = await sb.from('recdib_notes').select(META).order('updated_at', { ascending: false });
  if (error) throw error;
  return data as NoteMeta[];
}

export async function createNote(mode: NoteMode = 'canvas', groupId: string | null = null): Promise<NoteRow> {
  const content: NoteContent = { v: 1, strokes: [], ...(mode === 'notebook' ? { mode } : {}) };
  const { data, error } = await sb
    .from('recdib_notes')
    .insert({ content, updated_by_device: sessionId, updated_by_label: deviceLabel(), ...(groupId ? { group_id: groupId } : {}) })
    .select(`${META}, content`)
    .single();
  if (error) throw error;
  return data as NoteRow;
}

export async function getNote(id: string): Promise<NoteRow> {
  const { data, error } = await sb.from('recdib_notes').select(`${META}, content`).eq('id', id).single();
  if (error) throw error;
  const row = data as NoteRow;
  if (!row.content || !Array.isArray(row.content.strokes)) row.content = { v: 1, strokes: [] };
  return row;
}

export async function getNoteMeta(id: string): Promise<NoteMeta | null> {
  const { data, error } = await sb.from('recdib_notes').select(META).eq('id', id).maybeSingle();
  if (error) throw error;
  return data as NoteMeta | null;
}

export async function deleteNote(id: string): Promise<void> {
  const { error } = await sb.from('recdib_notes').delete().eq('id', id);
  if (error) throw error;
}

export type SaveResult =
  | { ok: true; meta: NoteMeta }
  | { ok: false; conflict: true; remote: NoteMeta | null };

/**
 * Guardado con control de concurrencia optimista: solo actualiza si la versión
 * en el servidor sigue siendo `baseVersion`. Si otro dispositivo guardó antes,
 * no toca nada y devuelve el conflicto para que la app pregunte al usuario.
 */
export async function saveNote(
  id: string,
  baseVersion: number,
  title: string,
  content: NoteContent,
): Promise<SaveResult> {
  const { data, error } = await sb
    .from('recdib_notes')
    .update({
      title,
      content,
      version: baseVersion + 1,
      updated_by_device: sessionId,
      updated_by_label: deviceLabel(),
    })
    .eq('id', id)
    .eq('version', baseVersion)
    .select(META)
    .maybeSingle();
  if (error) throw error;
  if (data) return { ok: true, meta: data as NoteMeta };
  return { ok: false, conflict: true, remote: await getNoteMeta(id) };
}

/** Sobrescribe la versión remota (solo tras confirmarlo el usuario). */
export async function overwriteNote(id: string, title: string, content: NoteContent): Promise<NoteMeta> {
  for (let i = 0; i < 3; i++) {
    const remote = await getNoteMeta(id);
    if (!remote) throw new Error('La nota ya no existe');
    const r = await saveNote(id, remote.version, title, content);
    if (r.ok) return r.meta;
  }
  throw new Error('La nota sigue cambiando en otro dispositivo; inténtalo de nuevo');
}

export async function saveAsCopy(title: string, content: NoteContent): Promise<NoteMeta> {
  const { data, error } = await sb
    .from('recdib_notes')
    .insert({ title, content, updated_by_device: sessionId, updated_by_label: deviceLabel() })
    .select(META)
    .single();
  if (error) throw error;
  return data as NoteMeta;
}

/** Escucha en vivo los guardados de esta nota (requiere Realtime activado en la tabla). */
export function watchNote(id: string, onRemoteUpdate: (meta: NoteMeta) => void): () => void {
  const channel = sb
    .channel(`recdib-note-${id}-${Math.random().toString(36).slice(2)}`)
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'recdib_notes', filter: `id=eq.${id}` },
      (payload) => onRemoteUpdate(payload.new as NoteMeta),
    )
    .subscribe();
  return () => {
    void sb.removeChannel(channel);
  };
}

// ───────── Listado, grupos y colores ─────────

/**
 * Notas con su grupo y color. Si la base aún no tiene esas columnas (falta la
 * migración 003), devuelve las notas sin ellos y `groups: false`.
 */
export async function listNotesWithGroups(): Promise<{ notes: NoteListItem[]; groups: boolean }> {
  const full = await sb.from('recdib_notes').select(`${META}, color, group_id`).order('updated_at', { ascending: false });
  if (!full.error) return { notes: full.data as NoteListItem[], groups: true };
  return { notes: await listNotes(), groups: false };
}

/** Cambia color o grupo sin tocar la versión (no es una edición del contenido). */
export async function setNoteProps(id: string, props: { color?: string | null; group_id?: string | null }): Promise<void> {
  const { error } = await sb.from('recdib_notes').update(props).eq('id', id);
  if (error) throw error;
}

export async function listGroups(): Promise<NoteGroup[]> {
  const { data, error } = await sb.from('recdib_groups').select('id, name, color, created_at').order('created_at', { ascending: true });
  if (error) throw error;
  return data as NoteGroup[];
}

export async function createGroup(name: string, color: string | null): Promise<NoteGroup> {
  const { data, error } = await sb.from('recdib_groups').insert({ name, color }).select('id, name, color, created_at').single();
  if (error) throw error;
  return data as NoteGroup;
}

export async function updateGroup(id: string, props: { name?: string; color?: string | null }): Promise<void> {
  const { error } = await sb.from('recdib_groups').update(props).eq('id', id);
  if (error) throw error;
}

/** Borra el grupo; sus notas no se borran, quedan sin grupo. */
export async function deleteGroup(id: string): Promise<void> {
  const { error } = await sb.from('recdib_groups').delete().eq('id', id);
  if (error) throw error;
}
