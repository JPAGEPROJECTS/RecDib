import { cachedRecordingBlob, extensionFor, recordingBlob } from './audio';
import type { RecordingRow } from './types';

/**
 * Exportación de grabaciones: descarga directa, menú Compartir del sistema
 * (Android/iPhone: guardar en Archivos, Drive, WhatsApp…) o un .zip con todas.
 */

/** Nombre legible: "Clase de física - 2026-12-03 14-05.m4a". */
export function recordingFileName(row: RecordingRow, noteTitle: string): string {
  const d = new Date(row.created_at);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}`;
  return `${safeName(noteTitle)} - ${stamp}.${extensionFor(row.mime_type)}`;
}

function safeName(s: string): string {
  // Caracteres no válidos en Windows/Android/iOS fuera; acentos y espacios se conservan.
  const clean = s.replace(/[\/:*?"<>|\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return clean || 'Grabación';
}

/** Descarga un archivo (Android, escritorio y Safari en el navegador). */
export function saveFile(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** ¿Permite este navegador compartir archivos (menú Compartir del sistema)? */
export function canShareFiles(): boolean {
  try {
    const probe = new File([new Blob(['x'], { type: 'audio/mp4' })], 'x.m4a', { type: 'audio/mp4' });
    return typeof navigator.canShare === 'function' && navigator.canShare({ files: [probe] });
  } catch {
    return false;
  }
}

export type ShareResult = 'shared' | 'cancelled' | 'needs-tap';

/**
 * Abre el menú Compartir con el audio. Si hubo que descargarlo primero, el
 * navegador puede haber retirado el permiso del toque: entonces devuelve
 * 'needs-tap' (el audio ya queda en memoria y el siguiente toque es inmediato).
 */
export async function shareRecording(row: RecordingRow, noteTitle: string): Promise<ShareResult> {
  const wasCached = Boolean(cachedRecordingBlob(row));
  const blob = await recordingBlob(row);
  const file = new File([blob], recordingFileName(row, noteTitle), { type: blob.type });
  try {
    await navigator.share({ files: [file], title: file.name });
    return 'shared';
  } catch (err) {
    const name = (err as Error).name;
    if (name === 'AbortError') return 'cancelled';
    if (name === 'NotAllowedError' && !wasCached) return 'needs-tap';
    throw err;
  }
}

export async function downloadRecording(row: RecordingRow, noteTitle: string): Promise<void> {
  saveFile(await recordingBlob(row), recordingFileName(row, noteTitle));
}

/** Todas las grabaciones de la nota en un .zip (sin recomprimir: el audio ya va comprimido). */
export async function downloadAllRecordings(
  rows: RecordingRow[],
  noteTitle: string,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  const { zipSync } = await import('fflate');
  const files: Record<string, Uint8Array> = {};
  let done = 0;
  for (const row of rows) {
    let name = recordingFileName(row, noteTitle);
    // Dos grabaciones en el mismo minuto: "… (2).m4a".
    for (let n = 2; files[name]; n++) name = recordingFileName(row, noteTitle).replace(/(\.\w+)$/, ` (${n})$1`);
    files[name] = new Uint8Array(await (await recordingBlob(row)).arrayBuffer());
    onProgress?.(++done, rows.length);
  }
  const zip = zipSync(files, { level: 0 });
  saveFile(new Blob([zip as BlobPart], { type: 'application/zip' }), `${safeName(noteTitle)} - grabaciones.zip`);
}
