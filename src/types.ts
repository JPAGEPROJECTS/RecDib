export type Tool = 'pen' | 'highlighter' | 'eraser' | 'pan' | 'text' | 'select' | 'shape';

export type ShapeKind = 'line' | 'arrow' | 'rect' | 'ellipse' | 'triangle';

export interface Stroke {
  id: string;
  tool: 'pen' | 'highlighter';
  color: string;
  /** Grosor base en unidades del lienzo (mundo). */
  width: number;
  /** Triples planos x, y, presión (0..1) en coordenadas del lienzo. */
  pts: number[];
  /** Forma (recta, rectángulo…): se dibuja con segmentos rectos, sin suavizar. */
  shape?: ShapeKind;
  /** Forma cerrada rellena del mismo color. */
  fill?: boolean;
}

/** Texto escrito con teclado (o convertido desde la escritura a mano). */
export interface TextBox {
  id: string;
  /** Esquina superior izquierda en coordenadas del lienzo. */
  x: number;
  y: number;
  text: string;
  /** Tamaño de letra en unidades del lienzo. */
  size: number;
  color: string;
}

export interface NoteContent {
  v: 1;
  strokes: Stroke[];
  /** Opcional: las notas anteriores a esta función no lo tienen. */
  texts?: TextBox[];
  /** 'notebook': páginas como un cuaderno; 'canvas' (o ausente): lienzo infinito. */
  mode?: NoteMode;
}

export type NoteMode = 'canvas' | 'notebook';

export interface NoteMeta {
  id: string;
  title: string;
  version: number;
  updated_at: string;
  updated_by_device: string | null;
  updated_by_label: string | null;
}

export interface NoteRow extends NoteMeta {
  content: NoteContent;
}

export interface RecordingRow {
  id: string;
  note_id: string;
  storage_path: string;
  mime_type: string;
  duration_ms: number | null;
  device_label: string | null;
  /** Página del cuaderno (1, 2, …) visible al empezar a grabar; null en modo lienzo. */
  page?: number | null;
  created_at: string;
}

/** Datos de la nota para el listado (grupo y color pueden faltar sin la migración 003). */
export interface NoteListItem extends NoteMeta {
  color?: string | null;
  group_id?: string | null;
}

export interface NoteGroup {
  id: string;
  name: string;
  color: string | null;
  created_at: string;
}
