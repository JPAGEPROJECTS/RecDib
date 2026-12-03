import { uuid } from './device';
import type { NoteContent, NoteMode, ShapeKind, Stroke, TextBox, Tool } from './types';

interface View {
  /** pantalla = mundo * s + (x, y) */
  x: number;
  y: number;
  s: number;
}

type Removed = { stroke: Stroke; index: number }[];

type Action =
  | { kind: 'add'; stroke: Stroke }
  | { kind: 'remove'; items: Removed; texts?: TextBox[] }
  /** Elementos arrastrados a otro sitio. */
  | { kind: 'move'; strokes: Stroke[]; textIds: string[]; dx: number; dy: number }
  /** Borrador por área: trazos originales quitados y trozos que quedaron. */
  | { kind: 'erase'; removed: Removed; added: Stroke[]; texts: TextBox[] }
  /** Crear (before = null), editar o borrar (after = null) un texto. */
  | { kind: 'text'; before: TextBox | null; after: TextBox | null }
  /** Escritura a mano convertida en texto: se quitan trazos y se añade un texto. */
  | { kind: 'convert'; removed: Removed; text: TextBox };

export interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Tamaño de página del cuaderno (unidades del lienzo, proporción A4). */
export const PAGE_W = 820;
export const PAGE_H = 1160;
const PAGE_GAP = 48;
const PAGE_PITCH = PAGE_H + PAGE_GAP;
const LINE_GAP = 34;
const LINE_TOP = 120;
const MARGIN_X = 84;

export type SizedTool = 'pen' | 'highlighter' | 'eraser' | 'text';
export const SIZE_RANGE: Record<SizedTool, [number, number]> = {
  pen: [1, 30],
  highlighter: [6, 80],
  eraser: [8, 120],
  text: [12, 96],
};
const DEFAULT_SIZES: Record<SizedTool, number> = { pen: 3, highlighter: 18, eraser: 24, text: 28 };

function loadSizes(): Record<SizedTool, number> {
  try {
    const saved = JSON.parse(localStorage.getItem('recdib.sizes') ?? '{}');
    const out = { ...DEFAULT_SIZES };
    for (const k of Object.keys(out) as SizedTool[]) {
      const v = Number(saved[k]);
      if (Number.isFinite(v)) out[k] = Math.min(SIZE_RANGE[k][1], Math.max(SIZE_RANGE[k][0], v));
    }
    return out;
  } catch {
    return { ...DEFAULT_SIZES };
  }
}

export type EraserMode = 'area' | 'stroke';

const MIN_SCALE = 0.2;
const MAX_SCALE = 8;
export const TEXT_FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
export const TEXT_LINE = 1.25;

export class Board {
  readonly el: HTMLDivElement;
  private base: HTMLCanvasElement;
  private live: HTMLCanvasElement;
  private cb: CanvasRenderingContext2D;
  private cl: CanvasRenderingContext2D;

  private strokes: Stroke[] = [];
  private texts: TextBox[] = [];
  private bboxes = new WeakMap<Stroke, BBox>();
  private view: View = { x: 0, y: 0, s: 1 };
  private w = 0;
  private h = 0;
  private dpr = 1;

  private undoStack: Action[] = [];
  private redoStack: Action[] = [];

  private current: Stroke | null = null;
  private erasing: {
    /** Trazos que existían antes de empezar a borrar (con su posición). */
    removed: Removed;
    /** Trozos creados al cortar trazos en este mismo gesto. */
    created: Set<Stroke>;
    texts: TextBox[];
    /** Último punto borrado (mundo), para no dejar huecos al mover rápido. */
    last: [number, number] | null;
  } | null = null;
  /** Forma que dibuja la herramienta de formas, y si va rellena. */
  shapeKind: ShapeKind = (localStorage.getItem('recdib.shape') as ShapeKind | null) ?? 'line';
  shapeFill = localStorage.getItem('recdib.shapeFill') === '1';
  /** Punto donde empezó la forma en curso (mundo). */
  private shapeAnchor: [number, number] | null = null;
  /** Por área (corta solo lo que toca el círculo) o por trazo (borra el elemento entero). */
  eraserMode: EraserMode = localStorage.getItem('recdib.eraserMode') === 'stroke' ? 'stroke' : 'area';
  /** Rectángulo de selección en curso, en coordenadas de pantalla. */
  private selRect: { x0: number; y0: number; x1: number; y1: number } | null = null;
  private selection = new Set<Stroke>();
  private selTexts = new Set<string>();
  /** Arrastre de la selección: último punto (mundo) y desplazamiento total. */
  private moving: { lx: number; ly: number; dx: number; dy: number } | null = null;
  /** Círculo que muestra el tamaño del borrador/bolígrafo bajo el puntero (pantalla). */
  private cursor: { x: number; y: number } | null = null;
  private mode: NoteMode = 'canvas';
  /** Grabaciones por página (número de página → cantidad), para marcarlas. */
  private pageMarks = new Map<number, number>();
  private needsFit = true;
  /** Página que se ve en modo cuaderno (0, 1, …): se muestra una sola hoja. */
  private page = 0;
  /** Texto que se está editando: no se pinta en el lienzo (lo cubre el editor). */
  private editingId: string | null = null;

  private baseDirty = true;
  private liveDirty = false;
  private raf = 0;

  tool: Tool = 'pen';
  color = '#1b1b1f';
  /** Tamaño por herramienta: grosor (bolígrafo, resaltador), diámetro en pantalla (borrador), letra (texto). */
  readonly sizes = loadSizes();

  /** Se llama cuando cambia el contenido (no la vista). */
  onChange: () => void = () => {};
  /** Se llama cuando cambia la disponibilidad de deshacer/rehacer. */
  onHistory: () => void = () => {};
  /** Se llama cuando cambia la selección. */
  onSelection: () => void = () => {};
  /** Se llama cuando se mueve o se hace zoom en la vista. */
  onView: () => void = () => {};

  constructor() {
    this.el = document.createElement('div');
    this.el.className = 'board';
    this.base = document.createElement('canvas');
    this.live = document.createElement('canvas');
    this.live.className = 'live';
    this.el.append(this.base, this.live);
    this.cb = this.base.getContext('2d')!;
    this.cl = this.live.getContext('2d')!;
    new ResizeObserver(() => this.resize()).observe(this.el);
  }

  // ───────── Contenido ─────────

  setContent(c: NoteContent, keepView = false): void {
    this.strokes = c.strokes.map((s) => ({ ...s, pts: s.pts.slice() }));
    this.texts = (c.texts ?? []).map((t) => ({ ...t }));
    const prevMode = this.mode;
    this.mode = c.mode === 'notebook' ? 'notebook' : 'canvas';
    if (prevMode !== this.mode) keepView = false;
    if (!keepView) this.page = 0;
    this.undoStack = [];
    this.redoStack = [];
    this.current = null;
    this.erasing = null;
    this.selRect = null;
    this.editingId = null;
    this.moving = null;
    this.clearSelection();
    if (!keepView) this.fitView();
    this.onHistory();
    this.invalidate();
  }

  getContent(): NoteContent {
    const c: NoteContent = { v: 1, strokes: this.strokes, texts: this.texts };
    if (this.mode === 'notebook') c.mode = 'notebook';
    return c;
  }

  // ───────── Tamaños ─────────

  setSize(t: SizedTool, v: number): void {
    const [lo, hi] = SIZE_RANGE[t];
    this.sizes[t] = Math.min(hi, Math.max(lo, Math.round(v)));
    try {
      localStorage.setItem('recdib.sizes', JSON.stringify(this.sizes));
    } catch {
      /* sin almacenamiento */
    }
    this.liveDirty = true;
    this.schedule();
  }

  /** Muestra (o quita con null) el círculo del tamaño bajo el puntero. */
  showCursor(sx: number | null, sy = 0): void {
    const next = sx === null ? null : { x: sx, y: sy };
    if (!next && !this.cursor) return;
    this.cursor = next;
    this.liveDirty = true;
    this.schedule();
  }

  /** Diámetro en pantalla del círculo de la herramienta actual (0 = no se muestra). */
  private cursorDiameter(): number {
    if (this.tool === 'eraser') return this.sizes.eraser;
    if (this.tool === 'pen') return this.sizes.pen * this.view.s;
    if (this.tool === 'highlighter') return this.sizes.highlighter * this.view.s;
    return 0;
  }

  // ───────── Cuaderno / lienzo ─────────

  get noteMode(): NoteMode {
    return this.mode;
  }

  setMode(m: NoteMode): void {
    if (m === this.mode) return;
    this.mode = m;
    this.fitView();
    this.onChange();
  }

  /** Páginas que se dibujan: las usadas y una en blanco al final. */
  get pageCount(): number {
    let maxY = 0;
    for (const s of this.strokes) maxY = Math.max(maxY, this.bbox(s).maxY);
    for (const t of this.texts) maxY = Math.max(maxY, t.y + this.textSize(t).h);
    let last = Math.max(0, Math.floor(maxY / PAGE_PITCH));
    for (const p of this.pageMarks.keys()) last = Math.max(last, p - 1);
    return last + 2;
  }

  /** Página (1, 2, …) que se está viendo; null en modo lienzo. */
  currentPage(): number | null {
    return this.mode === 'notebook' ? this.page + 1 : null;
  }

  /** Muestra otra página entera (pasar hoja). */
  goToPage(n: number): void {
    if (this.mode !== 'notebook') return;
    this.page = Math.min(this.pageCount, Math.max(1, Math.round(n))) - 1;
    this.fitView();
  }

  /** Pasa a la hoja siguiente (+1) o anterior (−1). Devuelve si cambió. */
  flipPage(dir: 1 | -1): boolean {
    const cur = this.page + 1;
    const next = Math.min(this.pageCount, Math.max(1, cur + dir));
    if (next === cur) return false;
    this.goToPage(next);
    return true;
  }

  /** ¿La hoja se ve entera (sin zoom de más)? Entonces deslizar pasa de página. */
  get atPageFit(): boolean {
    return this.mode === 'notebook' && this.view.s <= this.pageFitScale() * 1.08;
  }

  /** Espacio que se deja abajo para la barra de páginas. */
  private static readonly NAV_SPACE = 64;

  private pageFitScale(): number {
    return Math.max(0.05, Math.min(1.5, (this.w - 24) / PAGE_W, (this.h - 20 - Board.NAV_SPACE) / PAGE_H));
  }

  setPageMarks(marks: Map<number, number>): void {
    this.pageMarks = marks;
    this.baseDirty = true;
    this.schedule();
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }
  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }
  get busy(): boolean {
    return this.current !== null || this.erasing !== null || this.selRect !== null || this.editingId !== null || this.moving !== null;
  }

  // ───────── Coordenadas y vista ─────────

  /** Coordenadas de un PointerEvent relativas al lienzo. */
  local(e: { clientX: number; clientY: number }): [number, number] {
    const r = this.el.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  toWorld(sx: number, sy: number): [number, number] {
    return [(sx - this.view.x) / this.view.s, (sy - this.view.y) / this.view.s];
  }

  toScreen(x: number, y: number): [number, number] {
    return [x * this.view.s + this.view.x, y * this.view.s + this.view.y];
  }

  panBy(dx: number, dy: number): void {
    this.view.x += dx;
    this.view.y += dy;
    this.viewChanged();
  }

  zoomAt(sx: number, sy: number, factor: number): void {
    const s = Math.min(MAX_SCALE, Math.max(MIN_SCALE, this.view.s * factor));
    const k = s / this.view.s;
    this.view.x = sx - (sx - this.view.x) * k;
    this.view.y = sy - (sy - this.view.y) * k;
    this.view.s = s;
    this.viewChanged();
  }

  resetView(): void {
    this.fitView();
  }

  /** Vista inicial: en cuaderno, la hoja actual entera y centrada; en lienzo, escala 1. */
  private fitView(): void {
    if (!this.w) {
      this.needsFit = true;
      return;
    }
    this.needsFit = false;
    if (this.mode === 'notebook') {
      const s = this.pageFitScale();
      const top = this.page * PAGE_PITCH * s;
      const y = Math.max(10, (this.h - Board.NAV_SPACE - PAGE_H * s) / 2);
      this.view = { x: (this.w - PAGE_W * s) / 2, y: y - top, s };
    } else {
      this.view = { x: 0, y: 0, s: 1 };
    }
    this.viewChanged();
  }

  get zoom(): number {
    return this.view.s;
  }

  private viewChanged(): void {
    this.invalidate();
    this.onView();
  }

  private resize(): void {
    const r = this.el.getBoundingClientRect();
    this.dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.w = r.width;
    this.h = r.height;
    for (const c of [this.base, this.live]) {
      c.width = Math.max(1, Math.round(r.width * this.dpr));
      c.height = Math.max(1, Math.round(r.height * this.dpr));
    }
    if (this.needsFit && this.w > 0) this.fitView();
    else this.viewChanged();
  }

  // ───────── Trazos ─────────

  setShape(kind: ShapeKind, fill = this.shapeFill): void {
    this.shapeKind = kind;
    this.shapeFill = fill;
    try {
      localStorage.setItem('recdib.shape', kind);
      localStorage.setItem('recdib.shapeFill', fill ? '1' : '0');
    } catch {
      /* sin almacenamiento */
    }
  }

  beginStroke(sx: number, sy: number, pressure: number): void {
    const [x, y] = this.toWorld(sx, sy);
    if (this.tool === 'shape') {
      this.shapeAnchor = [x, y];
      const closed = this.shapeKind === 'rect' || this.shapeKind === 'ellipse' || this.shapeKind === 'triangle';
      this.current = {
        id: uuid(),
        tool: 'pen',
        color: this.color,
        width: this.sizes.pen,
        pts: [round(x), round(y), 0.5],
        shape: this.shapeKind,
        ...(closed && this.shapeFill ? { fill: true } : {}),
      };
      this.liveDirty = true;
      this.schedule();
      return;
    }
    const tool = this.tool === 'highlighter' ? 'highlighter' : 'pen';
    this.current = {
      id: uuid(),
      tool,
      color: this.color,
      width: this.sizes[tool],
      pts: [round(x), round(y), round2(pressure)],
    };
    this.liveDirty = true;
    this.schedule();
  }

  extendStroke(sx: number, sy: number, pressure: number): void {
    const s = this.current;
    if (!s) return;
    const [x, y] = this.toWorld(sx, sy);
    if (this.shapeAnchor && s.shape) {
      s.pts = shapePoints(s.shape, this.shapeAnchor[0], this.shapeAnchor[1], x, y, s.width);
      this.liveDirty = true;
      this.schedule();
      return;
    }
    const n = s.pts.length;
    // Ignora puntos casi idénticos (menos datos, mismo trazo).
    if (Math.hypot(x - s.pts[n - 3], y - s.pts[n - 2]) * this.view.s < 0.75) return;
    s.pts.push(round(x), round(y), round2(pressure));
    this.liveDirty = true;
    this.schedule();
  }

  endStroke(): void {
    const s = this.current;
    this.current = null;
    const shape = this.shapeAnchor;
    this.shapeAnchor = null;
    if (!s) return;
    if (shape) {
      // Un toque sin arrastrar no crea una forma.
      const b = this.bbox(s);
      this.bboxes.delete(s);
      if (Math.max(b.maxX - b.minX, b.maxY - b.minY) * this.view.s < 4) {
        this.liveDirty = true;
        this.schedule();
        return;
      }
    }
    this.strokes.push(s);
    this.push({ kind: 'add', stroke: s });
    this.baseDirty = true;
    this.liveDirty = true;
    this.schedule();
  }

  /** Descarta el trazo en curso (p. ej. al pasar de un dedo a pellizco). */
  cancelStroke(): void {
    if (!this.current) return;
    this.current = null;
    this.shapeAnchor = null;
    this.liveDirty = true;
    this.schedule();
  }

  // ───────── Borrador (por área o por trazo) ─────────

  setEraserMode(m: EraserMode): void {
    this.eraserMode = m;
    try {
      localStorage.setItem('recdib.eraserMode', m);
    } catch {
      /* sin almacenamiento */
    }
  }

  beginErase(sx: number, sy: number, mode: EraserMode = this.eraserMode): void {
    this.erasing = { removed: [], created: new Set(), texts: [], last: null };
    this.eraseModeNow = mode;
    this.eraseAt(sx, sy);
  }

  private eraseModeNow: EraserMode = 'area';

  eraseAt(sx: number, sy: number): void {
    const er = this.erasing;
    if (!er) return;
    const [x, y] = this.toWorld(sx, sy);
    const r = this.sizes.eraser / 2 / this.view.s;
    // Si el puntero saltó, se borra también el camino intermedio.
    const pts: [number, number][] = [];
    if (er.last) {
      const [lx, ly] = er.last;
      const n = Math.min(60, Math.ceil(Math.hypot(x - lx, y - ly) / (r * 0.5)));
      for (let k = 1; k < n; k++) pts.push([lx + ((x - lx) * k) / n, ly + ((y - ly) * k) / n]);
    }
    pts.push([x, y]);
    er.last = [x, y];
    let changed = false;
    for (const [px, py] of pts) changed = this.eraseOne(px, py, r) || changed;
    if (changed) {
      this.baseDirty = true;
      this.schedule();
    }
  }

  private eraseOne(x: number, y: number, r: number): boolean {
    const er = this.erasing!;
    let changed = false;
    for (let i = this.strokes.length - 1; i >= 0; i--) {
      const s = this.strokes[i];
      if (!hits(s, this.bbox(s), x, y, r)) continue;
      let pieces: Stroke[] = [];
      // Una forma rellena no se parte: se borra entera.
      if (this.eraseModeNow === 'area' && !s.fill) {
        const cut = cutStroke(s, x, y, r);
        if (!cut) continue; // lo roza pero no queda ningún punto dentro
        pieces = cut;
      }
      this.strokes.splice(i, 1, ...pieces);
      for (const p of pieces) er.created.add(p);
      // Un trozo creado en este gesto no hace falta recordarlo como "quitado".
      if (er.created.has(s)) er.created.delete(s);
      else er.removed.push({ stroke: s, index: i });
      changed = true;
    }
    if (this.eraseModeNow === 'stroke') {
      // Por elemento también se borran los textos que toca.
      for (let i = this.texts.length - 1; i >= 0; i--) {
        const t = this.texts[i];
        const { w, h } = this.textSize(t);
        const nx = Math.max(t.x, Math.min(x, t.x + w));
        const ny = Math.max(t.y, Math.min(y, t.y + h));
        if (Math.hypot(x - nx, y - ny) > r) continue;
        er.texts.push(t);
        this.texts.splice(i, 1);
        changed = true;
      }
    }
    return changed;
  }

  endErase(): void {
    const er = this.erasing;
    this.erasing = null;
    if (!er) return;
    const added = this.strokes.filter((s) => er.created.has(s));
    if (!er.removed.length && !added.length && !er.texts.length) return;
    if (!added.length) this.push({ kind: 'remove', items: er.removed, texts: er.texts });
    else this.push({ kind: 'erase', removed: er.removed, added, texts: er.texts });
  }

  // ───────── Textos ─────────

  /** Texto bajo un punto de la pantalla (el de más arriba), si lo hay. */
  textAt(sx: number, sy: number): TextBox | null {
    const [x, y] = this.toWorld(sx, sy);
    for (let i = this.texts.length - 1; i >= 0; i--) {
      const t = this.texts[i];
      const { w, h } = this.textSize(t);
      const pad = 6 / this.view.s;
      if (x >= t.x - pad && x <= t.x + w + pad && y >= t.y - pad && y <= t.y + h + pad) return t;
    }
    return null;
  }

  textSize(t: TextBox): { w: number; h: number } {
    const ctx = this.cb;
    ctx.save();
    ctx.font = `${t.size}px ${TEXT_FONT}`;
    const lines = t.text.split('\n');
    const w = Math.max(t.size * 0.5, ...lines.map((l) => ctx.measureText(l).width));
    ctx.restore();
    return { w, h: lines.length * t.size * TEXT_LINE };
  }

  /** Oculta un texto mientras se edita encima (null = ninguno). */
  setEditing(id: string | null): void {
    this.editingId = id;
    this.baseDirty = true;
    this.schedule();
  }

  /**
   * Guarda el resultado de editar un texto: crear (before = null), cambiar o
   * borrar (after = null o texto vacío). Queda en el historial de deshacer.
   */
  commitText(before: TextBox | null, after: TextBox | null): void {
    if (after && !after.text.trim()) after = null;
    if (!before && !after) return;
    if (before && after && before.text === after.text && before.size === after.size && before.color === after.color && before.x === after.x && before.y === after.y) return;
    const a: Action = { kind: 'text', before, after };
    this.apply(a, false);
    this.push(a);
  }

  private putText(id: string, t: TextBox | null): void {
    const i = this.texts.findIndex((x) => x.id === id);
    if (t) {
      if (i >= 0) this.texts[i] = { ...t };
      else this.texts.push({ ...t });
    } else if (i >= 0) {
      this.texts.splice(i, 1);
    }
  }

  // ───────── Selección por rectángulo ─────────

  beginSelect(sx: number, sy: number): void {
    this.clearSelection();
    this.selRect = { x0: sx, y0: sy, x1: sx, y1: sy };
    this.liveDirty = true;
    this.schedule();
  }

  updateSelect(sx: number, sy: number): void {
    if (!this.selRect) return;
    this.selRect.x1 = sx;
    this.selRect.y1 = sy;
    this.liveDirty = true;
    this.schedule();
  }

  /**
   * Selecciona los trazos con algún punto dentro del rectángulo y los textos
   * que lo toquen. Un toque (sin arrastrar) selecciona el elemento de debajo.
   */
  endSelect(): void {
    const r = this.selRect;
    this.selRect = null;
    if (!r) return;
    if (Math.abs(r.x1 - r.x0) < 8 && Math.abs(r.y1 - r.y0) < 8) {
      this.pickAt(r.x0, r.y0);
      return;
    }
    const [ax, ay] = this.toWorld(Math.min(r.x0, r.x1), Math.min(r.y0, r.y1));
    const [bx, by] = this.toWorld(Math.max(r.x0, r.x1), Math.max(r.y0, r.y1));
    for (const t of this.texts) {
      const { w, h } = this.textSize(t);
      if (t.x <= bx && t.x + w >= ax && t.y <= by && t.y + h >= ay) this.selTexts.add(t.id);
    }
    for (const s of this.strokes) {
      const b = this.bbox(s);
      if (b.maxX < ax || b.minX > bx || b.maxY < ay || b.minY > by) continue;
      for (let i = 0; i < s.pts.length; i += 3) {
        const x = s.pts[i];
        const y = s.pts[i + 1];
        if (x >= ax && x <= bx && y >= ay && y <= by) {
          this.selection.add(s);
          break;
        }
      }
    }
    this.liveDirty = true;
    this.schedule();
    this.onSelection();
  }

  /** Selecciona el texto o trazo que hay bajo un punto (el de más arriba). */
  private pickAt(sx: number, sy: number): void {
    const t = this.textAt(sx, sy);
    if (t) this.selTexts.add(t.id);
    else {
      const [x, y] = this.toWorld(sx, sy);
      const r = 8 / this.view.s;
      for (let i = this.strokes.length - 1; i >= 0; i--) {
        const s = this.strokes[i];
        if (hits(s, this.bbox(s), x, y, r)) {
          this.selection.add(s);
          break;
        }
      }
    }
    this.liveDirty = true;
    this.schedule();
    this.onSelection();
  }

  /** ¿Está este punto (pantalla) dentro de la caja de la selección? */
  inSelection(sx: number, sy: number): boolean {
    const b = this.selectionScreenBox();
    const p = 14;
    return !!b && sx >= b.minX - p && sx <= b.maxX + p && sy >= b.minY - p && sy <= b.maxY + p;
  }

  // ───────── Mover la selección ─────────

  beginMove(sx: number, sy: number): void {
    const [x, y] = this.toWorld(sx, sy);
    this.moving = { lx: x, ly: y, dx: 0, dy: 0 };
  }

  updateMove(sx: number, sy: number): void {
    const m = this.moving;
    if (!m) return;
    const [x, y] = this.toWorld(sx, sy);
    const dx = x - m.lx;
    const dy = y - m.ly;
    m.lx = x;
    m.ly = y;
    m.dx += dx;
    m.dy += dy;
    this.translate([...this.selection], [...this.selTexts], dx, dy);
  }

  endMove(): void {
    const m = this.moving;
    this.moving = null;
    if (!m) return;
    // Redondea el total para que los puntos guardados queden limpios.
    const dx = round(m.dx);
    const dy = round(m.dy);
    this.translate([...this.selection], [...this.selTexts], dx - m.dx, dy - m.dy);
    if (!dx && !dy) return;
    this.push({ kind: 'move', strokes: [...this.selection], textIds: [...this.selTexts], dx, dy });
  }

  private translate(strokes: Stroke[], textIds: string[], dx: number, dy: number): void {
    if (!dx && !dy) return;
    for (const s of strokes) {
      const p = s.pts;
      for (let i = 0; i < p.length; i += 3) {
        p[i] = round(p[i] + dx);
        p[i + 1] = round(p[i + 1] + dy);
      }
      this.bboxes.delete(s);
    }
    for (const id of textIds) {
      const t = this.texts.find((x) => x.id === id);
      if (t) {
        t.x = round(t.x + dx);
        t.y = round(t.y + dy);
      }
    }
    this.baseDirty = true;
    this.liveDirty = true;
    this.schedule();
    this.onView();
  }

  cancelSelect(): void {
    this.selRect = null;
    this.liveDirty = true;
    this.schedule();
  }

  clearSelection(): void {
    if (!this.selection.size && !this.selTexts.size) return;
    this.selection.clear();
    this.selTexts.clear();
    this.liveDirty = true;
    this.schedule();
    this.onSelection();
  }

  get selectionCount(): number {
    return this.selection.size + this.selTexts.size;
  }

  /** Trazos seleccionados (los que se pueden pasar a texto). */
  get selectedStrokeCount(): number {
    return this.selection.size;
  }

  /** Caja de la selección en coordenadas de pantalla (para colocar botones). */
  selectionScreenBox(): BBox | null {
    const b = this.selectionBox();
    if (!b) return null;
    const [x0, y0] = this.toScreen(b.minX, b.minY);
    const [x1, y1] = this.toScreen(b.maxX, b.maxY);
    return { minX: x0, minY: y0, maxX: x1, maxY: y1 };
  }

  private selectionBox(): BBox | null {
    const u = this.strokeSelectionBox() ?? { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    for (const t of this.texts) {
      if (!this.selTexts.has(t.id)) continue;
      const { w, h } = this.textSize(t);
      u.minX = Math.min(u.minX, t.x);
      u.minY = Math.min(u.minY, t.y);
      u.maxX = Math.max(u.maxX, t.x + w);
      u.maxY = Math.max(u.maxY, t.y + h);
    }
    return Number.isFinite(u.minX) ? u : null;
  }

  /** Caja solo de los trazos seleccionados (OCR). */
  private strokeSelectionBox(): BBox | null {
    if (!this.selection.size) return null;
    const u: BBox = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    for (const s of this.selection) {
      const b = this.bbox(s);
      const p = s.width / 2;
      u.minX = Math.min(u.minX, b.minX - p);
      u.minY = Math.min(u.minY, b.minY - p);
      u.maxX = Math.max(u.maxX, b.maxX + p);
      u.maxY = Math.max(u.maxY, b.maxY + p);
    }
    return u;
  }

  deleteSelection(): void {
    const texts = this.texts.filter((t) => this.selTexts.has(t.id));
    const items = this.takeSelection();
    for (const t of texts) this.putText(t.id, null);
    if (items.length || texts.length) this.push({ kind: 'remove', items, texts });
  }

  /**
   * Imagen de la selección para el OCR: trazos negros sobre blanco, sin
   * presión ni colores, a una escala cómoda para Tesseract.
   */
  renderSelectionForOcr(): HTMLCanvasElement | null {
    const b = this.strokeSelectionBox();
    if (!b) return null;
    const bw = b.maxX - b.minX;
    const bh = b.maxY - b.minY;
    const pad = 40;
    // Altura típica de letra ≈ mediana de la altura de los trazos. Se escala
    // para que mida ~56 px (donde Tesseract rinde mejor) y el grosor se hace
    // proporcional (~10 %), como en una letra impresa.
    const heights = [...this.selection]
      .map((s) => {
        const sb = this.bbox(s);
        return sb.maxY - sb.minY;
      })
      .filter((v) => v > 2)
      .sort((x, y) => x - y);
    const letterH = heights.length ? heights[Math.floor(heights.length / 2)] : bh;
    const k = Math.min(4, Math.max(0.3, 56 / Math.max(letterH, 1)), 2400 / Math.max(bw, bh, 1));
    const lw = Math.min(14, Math.max(3, letterH * k * 0.1));
    const c = document.createElement('canvas');
    c.width = Math.ceil(bw * k + pad * 2);
    c.height = Math.ceil(bh * k + pad * 2);
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.setTransform(k, 0, 0, k, pad - b.minX * k, pad - b.minY * k);
    ctx.strokeStyle = '#000';
    ctx.fillStyle = '#000';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const s of this.selection) {
      if (s.tool === 'highlighter' || s.shape) continue;
      ctx.lineWidth = lw / k;
      const p = s.pts;
      ctx.beginPath();
      ctx.moveTo(p[0], p[1]);
      if (p.length === 3) ctx.lineTo(p[0] + 0.1, p[1]);
      for (let i = 3; i < p.length; i += 3) ctx.lineTo(p[i], p[i + 1]);
      ctx.stroke();
    }
    return c;
  }

  /** Sustituye los trazos seleccionados por un texto en su lugar. */
  convertSelection(text: string): TextBox | null {
    const b = this.strokeSelectionBox();
    if (!b || !text.trim()) return null;
    const lines = text.split('\n').length;
    // Tamaño parecido al de la letra a mano original.
    const size = Math.round(Math.min(72, Math.max(16, (b.maxY - b.minY) / lines / TEXT_LINE)));
    const color = this.dominantSelectionColor();
    const removed = this.takeSelection();
    const t: TextBox = { id: uuid(), x: round(b.minX), y: round(b.minY), text, size, color };
    this.putText(t.id, t);
    this.push({ kind: 'convert', removed, text: t });
    this.baseDirty = true;
    this.schedule();
    return t;
  }

  private dominantSelectionColor(): string {
    const count = new Map<string, number>();
    for (const s of this.selection) count.set(s.color, (count.get(s.color) ?? 0) + s.pts.length);
    let best = this.color;
    let n = -1;
    for (const [c, k] of count) if (k > n) [best, n] = [c, k];
    return best;
  }

  private takeSelection(): Removed {
    const items: Removed = [];
    for (let i = this.strokes.length - 1; i >= 0; i--) {
      if (this.selection.has(this.strokes[i])) {
        items.push({ stroke: this.strokes[i], index: i });
        this.strokes.splice(i, 1);
      }
    }
    this.selection.clear();
    this.selTexts.clear();
    this.onSelection();
    this.baseDirty = true;
    this.liveDirty = true;
    this.schedule();
    return items;
  }

  // ───────── Historial ─────────

  private push(a: Action): void {
    this.undoStack.push(a);
    if (this.undoStack.length > 200) this.undoStack.shift();
    this.redoStack = [];
    this.onHistory();
    this.onChange();
  }

  undo(): void {
    const a = this.undoStack.pop();
    if (!a) return;
    this.clearSelection();
    this.apply(a, true);
    this.redoStack.push(a);
    this.onHistory();
    this.onChange();
  }

  redo(): void {
    const a = this.redoStack.pop();
    if (!a) return;
    this.clearSelection();
    this.apply(a, false);
    this.undoStack.push(a);
    this.onHistory();
    this.onChange();
  }

  private reinsert(items: Removed): void {
    // Reinsertar en orden inverso al borrado para recuperar los índices.
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      this.strokes.splice(Math.min(it.index, this.strokes.length), 0, it.stroke);
    }
  }

  private dropStrokes(items: Removed): void {
    const set = new Set(items.map((it) => it.stroke));
    this.strokes = this.strokes.filter((s) => !set.has(s));
  }

  private apply(a: Action, reverse: boolean): void {
    switch (a.kind) {
      case 'add':
        if (reverse) this.strokes = this.strokes.filter((s) => s !== a.stroke);
        else this.strokes.push(a.stroke);
        break;
      case 'remove':
        if (reverse) this.reinsert(a.items);
        else this.dropStrokes(a.items);
        for (const t of a.texts ?? []) this.putText(t.id, reverse ? t : null);
        break;
      case 'erase': {
        const added = new Set(a.added);
        if (reverse) {
          this.strokes = this.strokes.filter((s) => !added.has(s));
          this.reinsert(a.removed);
        } else {
          this.dropStrokes(a.removed);
          this.strokes.push(...a.added);
        }
        for (const t of a.texts) this.putText(t.id, reverse ? t : null);
        break;
      }
      case 'move': {
        const k = reverse ? -1 : 1;
        this.translate(a.strokes, a.textIds, a.dx * k, a.dy * k);
        break;
      }
      case 'text': {
        const id = (a.after ?? a.before)!.id;
        this.putText(id, reverse ? a.before : a.after);
        break;
      }
      case 'convert':
        if (reverse) {
          this.putText(a.text.id, null);
          this.reinsert(a.removed);
        } else {
          this.dropStrokes(a.removed);
          this.putText(a.text.id, a.text);
        }
        break;
    }
    this.baseDirty = true;
    this.schedule();
  }

  // ───────── Render ─────────

  private invalidate(): void {
    this.baseDirty = true;
    this.liveDirty = true;
    this.schedule();
  }

  private schedule(): void {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      if (this.baseDirty) this.renderBase();
      if (this.liveDirty) this.renderLive();
    });
  }

  private prep(ctx: CanvasRenderingContext2D): void {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    const k = this.dpr * this.view.s;
    ctx.setTransform(k, 0, 0, k, this.view.x * this.dpr, this.view.y * this.dpr);
  }

  private renderBase(): void {
    this.baseDirty = false;
    const ctx = this.cb;
    this.prep(ctx);
    const [x0, y0] = this.toWorld(0, 0);
    const [x1, y1] = this.toWorld(this.w, this.h);
    const notebook = this.mode === 'notebook';
    if (notebook) {
      this.renderPages(ctx, x0, y0, x1, y1);
      // Solo se ve la hoja actual: lo de otras hojas queda recortado.
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, this.page * PAGE_PITCH, PAGE_W, PAGE_H);
      ctx.clip();
    }
    for (const s of this.strokes) {
      const b = this.bbox(s);
      const pad = s.width;
      if (b.maxX + pad < x0 || b.minX - pad > x1 || b.maxY + pad < y0 || b.minY - pad > y1) continue;
      drawStroke(ctx, s);
    }
    ctx.textBaseline = 'top';
    for (const t of this.texts) {
      if (t.id === this.editingId) continue;
      ctx.font = `${t.size}px ${TEXT_FONT}`;
      ctx.fillStyle = t.color;
      t.text.split('\n').forEach((line, i) => ctx.fillText(line, t.x, t.y + i * t.size * TEXT_LINE));
    }
    if (notebook) ctx.restore();
  }

  /** Fondo del cuaderno: hojas con renglones, margen, número y grabaciones. */
  private renderPages(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number): void {
    const s = this.view.s;
    ctx.fillStyle = '#d9dde5';
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    for (let i = this.page; i <= this.page; i++) {
      const top = i * PAGE_PITCH;
      ctx.save();
      ctx.shadowColor = 'rgba(0, 0, 0, 0.18)';
      ctx.shadowBlur = 12 * s * this.dpr;
      ctx.shadowOffsetY = 3 * s * this.dpr;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, top, PAGE_W, PAGE_H);
      ctx.restore();
      // Renglones.
      ctx.strokeStyle = '#c5d8f0';
      ctx.lineWidth = Math.max(1 / s, 1);
      ctx.beginPath();
      for (let y = top + LINE_TOP; y < top + PAGE_H - 40; y += LINE_GAP) {
        ctx.moveTo(0, y);
        ctx.lineTo(PAGE_W, y);
      }
      ctx.stroke();
      // Margen.
      ctx.strokeStyle = '#f0a8a8';
      ctx.beginPath();
      ctx.moveTo(MARGIN_X, top);
      ctx.lineTo(MARGIN_X, top + PAGE_H);
      ctx.stroke();
      // Número de página.
      ctx.fillStyle = '#9aa0ab';
      ctx.font = `16px ${TEXT_FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(String(i + 1), PAGE_W / 2, top + PAGE_H - 22);
      // Grabaciones hechas en esta página.
      const recs = this.pageMarks.get(i + 1);
      if (recs) {
        const label = recs === 1 ? '🎙 1 grabación' : `🎙 ${recs} grabaciones`;
        ctx.font = `600 15px ${TEXT_FONT}`;
        const w = ctx.measureText(label).width + 22;
        const bx = PAGE_W - w - 18;
        const by = top + 16;
        ctx.fillStyle = '#ffe3e6';
        roundRect(ctx, bx, by, w, 30, 15);
        ctx.fill();
        ctx.fillStyle = '#c2255c';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, bx + 11, by + 15.5);
      }
      ctx.textAlign = 'left';
    }
  }

  private renderLive(): void {
    this.liveDirty = false;
    const ctx = this.cl;
    this.prep(ctx);
    if (this.current) drawStroke(ctx, this.current);

    const sel = this.selectionBox();
    if (sel) {
      // Trazos seleccionados resaltados y caja discontinua alrededor.
      ctx.save();
      ctx.globalAlpha = 0.35;
      for (const s of this.selection) drawStroke(ctx, { ...s, color: '#4c7dff' });
      ctx.fillStyle = '#4c7dff';
      for (const t of this.texts) {
        if (!this.selTexts.has(t.id)) continue;
        const { w, h } = this.textSize(t);
        ctx.globalAlpha = 0.12;
        ctx.fillRect(t.x, t.y, w, h);
      }
      ctx.restore();
      ctx.save();
      ctx.setLineDash([6 / this.view.s, 4 / this.view.s]);
      ctx.lineWidth = 1.5 / this.view.s;
      ctx.strokeStyle = '#4c7dff';
      const p = 6 / this.view.s;
      ctx.strokeRect(sel.minX - p, sel.minY - p, sel.maxX - sel.minX + 2 * p, sel.maxY - sel.minY + 2 * p);
      ctx.restore();
    }

    const r = this.selRect;
    if (r) {
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.fillStyle = 'rgba(76, 125, 255, 0.08)';
      ctx.strokeStyle = '#4c7dff';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 4]);
      const x = Math.min(r.x0, r.x1);
      const y = Math.min(r.y0, r.y1);
      ctx.fillRect(x, y, Math.abs(r.x1 - r.x0), Math.abs(r.y1 - r.y0));
      ctx.strokeRect(x, y, Math.abs(r.x1 - r.x0), Math.abs(r.y1 - r.y0));
      ctx.setLineDash([]);
    }

    const c = this.cursor;
    const d = this.cursorDiameter();
    if (c && d > 0) {
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.arc(c.x, c.y, Math.max(d / 2, 1.5), 0, Math.PI * 2);
      if (this.tool === 'eraser') {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = 'rgba(30, 34, 44, 0.75)';
        ctx.stroke();
      } else {
        ctx.lineWidth = 1;
        ctx.strokeStyle = 'rgba(30, 34, 44, 0.55)';
        ctx.stroke();
      }
    }
  }

  private bbox(s: Stroke): BBox {
    let b = this.bboxes.get(s);
    if (b) return b;
    b = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    for (let i = 0; i < s.pts.length; i += 3) {
      const x = s.pts[i];
      const y = s.pts[i + 1];
      if (x < b.minX) b.minX = x;
      if (x > b.maxX) b.maxX = x;
      if (y < b.minY) b.minY = y;
      if (y > b.maxY) b.maxY = y;
    }
    this.bboxes.set(s, b);
    return b;
  }
}

// ───────── Utilidades de dibujo ─────────

const round = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

function drawStroke(ctx: CanvasRenderingContext2D, s: Stroke): void {
  const p = s.pts;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  const alpha = ctx.globalAlpha;

  if (s.shape) {
    // Formas: segmentos rectos (sin suavizar esquinas) y relleno opcional.
    ctx.lineWidth = s.width;
    ctx.beginPath();
    ctx.moveTo(p[0], p[1]);
    for (let i = 3; i < p.length; i += 3) ctx.lineTo(p[i], p[i + 1]);
    if (s.fill) {
      ctx.closePath();
      ctx.fill();
    }
    ctx.stroke();
    return;
  }

  if (p.length === 3) {
    // Un toque: un punto.
    ctx.globalAlpha = alpha * (s.tool === 'highlighter' ? 0.35 : 1);
    ctx.beginPath();
    ctx.arc(p[0], p[1], widthAt(s, p[2]) / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = alpha;
    return;
  }

  if (s.tool === 'highlighter' || constantPressure(p)) {
    // Un solo trazado: el resaltador no se oscurece en las uniones.
    ctx.globalAlpha = alpha * (s.tool === 'highlighter' ? 0.35 : 1);
    ctx.lineWidth = widthAt(s, p[2]);
    ctx.beginPath();
    ctx.moveTo(p[0], p[1]);
    for (let i = 3; i < p.length - 3; i += 3) {
      // Curva por los puntos medios: trazo suave.
      const mx = (p[i] + p[i + 3]) / 2;
      const my = (p[i + 1] + p[i + 4]) / 2;
      ctx.quadraticCurveTo(p[i], p[i + 1], mx, my);
    }
    ctx.lineTo(p[p.length - 3], p[p.length - 2]);
    ctx.stroke();
    ctx.globalAlpha = alpha;
    return;
  }

  // Trazo con presión (stylus): segmentos de grosor variable.
  for (let i = 3; i < p.length; i += 3) {
    ctx.lineWidth = widthAt(s, (p[i - 1] + p[i + 2]) / 2);
    ctx.beginPath();
    ctx.moveTo(p[i - 3], p[i - 2]);
    ctx.lineTo(p[i], p[i + 1]);
    ctx.stroke();
  }
}

function widthAt(s: Stroke, pressure: number): number {
  if (s.tool === 'highlighter' || s.shape) return s.width;
  return s.width * (0.35 + pressure * 1.3);
}

function constantPressure(p: number[]): boolean {
  const first = p[2];
  for (let i = 5; i < p.length; i += 3) if (p[i] !== first) return false;
  return true;
}

/**
 * Borra de un trazo lo que cae dentro del círculo (x, y, r) y devuelve los
 * trozos que quedan, o null si el círculo no llega a tocar ningún punto.
 * Los tramos cerca del círculo se subdividen para que el corte sea preciso.
 */
function cutStroke(s: Stroke, x: number, y: number, r: number): Stroke[] | null {
  const p = s.pts;
  const rr = r + (s.tool === 'highlighter' ? s.width : widthAt(s, 0.5)) / 2;
  const step = Math.max(0.5, r / 3);
  const dense: number[] = [p[0], p[1], p[2]];
  for (let i = 3; i < p.length; i += 3) {
    const ax = p[i - 3], ay = p[i - 2], ap = p[i - 1];
    const bx = p[i], by = p[i + 1], bp = p[i + 2];
    if (segDist(x, y, ax, ay, bx, by) <= rr + step) {
      const n = Math.min(400, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
      for (let k = 1; k < n; k++) {
        const t = k / n;
        dense.push(round(ax + (bx - ax) * t), round(ay + (by - ay) * t), round2(ap + (bp - ap) * t));
      }
    }
    dense.push(bx, by, bp);
  }
  const pieces: number[][] = [];
  let cur: number[] = [];
  let removed = false;
  for (let i = 0; i < dense.length; i += 3) {
    if (Math.hypot(dense[i] - x, dense[i + 1] - y) <= rr) {
      removed = true;
      if (cur.length) pieces.push(cur);
      cur = [];
    } else {
      cur.push(dense[i], dense[i + 1], dense[i + 2]);
    }
  }
  if (cur.length) pieces.push(cur);
  if (!removed) return null;
  // Un punto suelto que queda de un trazo largo no se conserva.
  return pieces
    .filter((pts) => pts.length >= 6 || p.length === 3)
    .map((pts) => ({ ...s, id: uuid(), pts }));
}

/**
 * Puntos de una forma entre el punto inicial (ax, ay) y el actual (bx, by).
 * Las rectas se ajustan a horizontal, vertical o 45° si están casi alineadas.
 */
function shapePoints(kind: ShapeKind, ax: number, ay: number, bx: number, by: number, width: number): number[] {
  const out: number[] = [];
  const add = (x: number, y: number) => out.push(round(x), round(y), 0.5);
  if (kind === 'line' || kind === 'arrow') {
    const len = Math.hypot(bx - ax, by - ay);
    let ang = Math.atan2(by - ay, bx - ax);
    const snap = Math.round(ang / (Math.PI / 4)) * (Math.PI / 4);
    if (Math.abs(ang - snap) < (5 * Math.PI) / 180) {
      ang = snap;
      bx = ax + Math.cos(ang) * len;
      by = ay + Math.sin(ang) * len;
    }
    add(ax, ay);
    add(bx, by);
    if (kind === 'arrow' && len > 0) {
      const head = Math.min(len * 0.4, Math.max(14, width * 4));
      for (const side of [1, -1]) {
        const a = ang + Math.PI - side * (Math.PI / 7);
        add(bx + Math.cos(a) * head, by + Math.sin(a) * head);
        add(bx, by);
      }
      out.length -= 3; // la última vuelta a la punta sobra
    }
    return out;
  }
  if (kind === 'rect') {
    add(ax, ay);
    add(bx, ay);
    add(bx, by);
    add(ax, by);
    add(ax, ay);
    return out;
  }
  if (kind === 'triangle') {
    add((ax + bx) / 2, ay);
    add(bx, by);
    add(ax, by);
    add((ax + bx) / 2, ay);
    return out;
  }
  // Elipse inscrita en el rectángulo arrastrado.
  const cx = (ax + bx) / 2;
  const cy = (ay + by) / 2;
  const rx = Math.abs(bx - ax) / 2;
  const ry = Math.abs(by - ay) / 2;
  const n = 72;
  for (let i = 0; i <= n; i++) {
    const t = (i / n) * Math.PI * 2;
    add(cx + Math.cos(t) * rx, cy + Math.sin(t) * ry);
  }
  return out;
}

function insidePolygon(p: number[], x: number, y: number): boolean {
  let inside = false;
  const n = p.length / 3;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = p[i * 3], yi = p[i * 3 + 1];
    const xj = p[j * 3], yj = p[j * 3 + 1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function hits(s: Stroke, b: BBox, x: number, y: number, r: number): boolean {
  const rr = r + s.width / 2;
  if (x < b.minX - rr || x > b.maxX + rr || y < b.minY - rr || y > b.maxY + rr) return false;
  const p = s.pts;
  if (s.fill && insidePolygon(p, x, y)) return true;
  if (p.length === 3) return Math.hypot(x - p[0], y - p[1]) <= rr;
  for (let i = 3; i < p.length; i += 3) {
    if (segDist(x, y, p[i - 3], p[i - 2], p[i], p[i + 1]) <= rr) return true;
  }
  return false;
}

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len = dx * dx + dy * dy;
  let t = len ? ((px - ax) * dx + (py - ay) * dy) / len : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
