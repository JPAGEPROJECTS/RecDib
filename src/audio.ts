import { sb, currentUserId } from './supabase';
import { deviceLabel, uuid } from './device';
import type { RecordingRow } from './types';

/**
 * Formatos en orden de preferencia. Chrome/Android/escritorio graban
 * WebM/Opus; Safari (iPhone, iPad, Mac) no lo admite en MediaRecorder y usa MP4/AAC.
 */
const CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/mp4',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/webm',
  'audio/aac',
  'audio/ogg;codecs=opus',
];

export function recordingSupported(): boolean {
  return typeof MediaRecorder !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
}

/** Devuelve el primer formato admitido, o '' para dejar que el navegador elija. */
export function pickAudioMime(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  for (const c of CANDIDATES) {
    if (MediaRecorder.isTypeSupported(c)) return c;
  }
  return '';
}

export function extensionFor(mime: string): string {
  const base = mime.split(';')[0].trim();
  if (base === 'audio/webm') return 'webm';
  if (base === 'audio/mp4' || base === 'audio/x-m4a') return 'm4a';
  if (base === 'audio/aac') return 'aac';
  if (base === 'audio/ogg') return 'ogg';
  return 'bin';
}

/** ¿Puede este navegador reproducir una grabación con este mimeType? */
export function canPlay(mime: string): boolean {
  const a = document.createElement('audio');
  return a.canPlayType(mime) !== '' || a.canPlayType(mime.split(';')[0]) !== '';
}

export interface Recorded {
  blob: Blob;
  mimeType: string;
  durationMs: number;
}

export class Recorder {
  private rec: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;

  get recording(): boolean {
    return this.rec?.state === 'recording';
  }

  get elapsedMs(): number {
    return this.recording ? performance.now() - this.startedAt : 0;
  }

  async start(): Promise<void> {
    if (!window.isSecureContext) {
      throw new Error('El micrófono solo funciona con HTTPS (o en localhost).');
    }
    if (!recordingSupported()) throw new Error('Este navegador no permite grabar audio.');
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    });
    const mimeType = pickAudioMime();
    // 32 kbps: voz clara y ~240 KB por minuto (≈ 70 h en el 1 GB del plan gratis).
    // Safari puede ignorar el valor y usar el suyo.
    this.rec = new MediaRecorder(this.stream, { audioBitsPerSecond: 32000, ...(mimeType ? { mimeType } : {}) });
    this.chunks = [];
    this.rec.ondataavailable = (e) => {
      if (e.data.size > 0) this.chunks.push(e.data);
    };
    // Trozos de 1 s: si la pestaña se cierra a medias, se pierde poco.
    this.rec.start(1000);
    this.startedAt = performance.now();
  }

  stop(): Promise<Recorded> {
    const rec = this.rec;
    if (!rec) return Promise.reject(new Error('No se está grabando'));
    return new Promise((resolve) => {
      rec.onstop = () => {
        const durationMs = Math.round(performance.now() - this.startedAt);
        // rec.mimeType es el formato real (puede añadir codecs); si viene vacío
        // se usa el del primer trozo o, en último caso, el preferido.
        const mimeType = rec.mimeType || this.chunks[0]?.type || pickAudioMime() || 'audio/webm';
        const blob = new Blob(this.chunks, { type: mimeType });
        this.cleanup();
        resolve({ blob, mimeType, durationMs });
      };
      rec.stop();
    });
  }

  cancel(): void {
    if (this.rec && this.rec.state !== 'inactive') {
      this.rec.onstop = null;
      this.rec.stop();
    }
    this.cleanup();
  }

  private cleanup(): void {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.rec = null;
    this.chunks = [];
  }
}

export async function uploadRecording(noteId: string, r: Recorded, page: number | null = null): Promise<RecordingRow> {
  const uid = await currentUserId();
  const id = uuid();
  const path = `${uid}/${noteId}/${id}.${extensionFor(r.mimeType)}`;
  const up = await sb.storage.from('recdib-recordings').upload(path, r.blob, {
    contentType: r.mimeType.split(';')[0],
    upsert: false,
  });
  if (up.error) throw up.error;
  const row = {
    id,
    note_id: noteId,
    storage_path: path,
    mime_type: r.mimeType,
    duration_ms: r.durationMs,
    device_label: deviceLabel(),
  };
  let { data, error } = await sb
    .from('recdib_recordings')
    .insert(page === null ? row : ({ ...row, page } as typeof row))
    .select()
    .single();
  // Base de datos sin la columna "page" (falta la migración): se guarda sin página.
  if (error && page !== null && /page/.test(error.message ?? '')) {
    console.warn('recdib_recordings.page no existe: ejecuta supabase/migrations/002_recording_page.sql');
    ({ data, error } = await sb.from('recdib_recordings').insert(row).select().single());
  }
  if (error) {
    await sb.storage.from('recdib-recordings').remove([path]);
    throw error;
  }
  return data as RecordingRow;
}

export async function listRecordings(noteId: string): Promise<RecordingRow[]> {
  const { data, error } = await sb
    .from('recdib_recordings')
    .select('*')
    .eq('note_id', noteId)
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data as RecordingRow[];
}

/** Audios ya descargados en esta sesión (reproducir y exportar no repiten la descarga). */
const blobCache = new Map<string, Blob>();

/**
 * Descarga el audio como Blob con su mimeType guardado. Así Safari recibe el
 * tipo correcto aunque el almacenamiento lo sirva como octet-stream.
 */
export async function recordingBlob(row: RecordingRow): Promise<Blob> {
  const hit = blobCache.get(row.id);
  if (hit) return hit;
  const { data, error } = await sb.storage.from('recdib-recordings').download(row.storage_path);
  if (error) throw error;
  const typed = new Blob([await data.arrayBuffer()], { type: row.mime_type.split(';')[0] });
  blobCache.set(row.id, typed);
  return typed;
}

export function cachedRecordingBlob(row: RecordingRow): Blob | undefined {
  return blobCache.get(row.id);
}

export async function loadRecordingBlobUrl(row: RecordingRow): Promise<string> {
  return URL.createObjectURL(await recordingBlob(row));
}

export async function deleteRecording(row: RecordingRow): Promise<void> {
  blobCache.delete(row.id);
  await sb.storage.from('recdib-recordings').remove([row.storage_path]);
  const { error } = await sb.from('recdib_recordings').delete().eq('id', row.id);
  if (error) throw error;
}

export function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
