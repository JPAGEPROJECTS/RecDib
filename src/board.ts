import { uuid } from './device';
import type { NoteContent, Stroke, TextBox, Tool } from './types';

interface View {
  /** pantalla = mundo * s + (x, y) */
  x: number;
  y: number;
  s: number;
}

type Removed = { stroke: Stroke; index: number }[];

type Action =
  | { kind: 'add'; stroke: Stroke }
  | { kind: 'remove'; items: Removed }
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
  private erasing: Removed | null = null;
  /** Rectángulo de selección en curso, en coordenadas de pantalla. */
  private selRect: { x0: number; y0: number; x1: number; y1: number } | null = null;
  private selection = new Set<Stroke>();
  /** Texto que se está editando: no se pinta en el lienzo (lo cubre el editor). */
  private editingId: string | null = null;

  private baseDirty = true;
  private liveDirty = false;
  private raf = 0;

  tool: Tool = 'pen';
  color = '#1b1b1f';
  width = 3;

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
    this.undoStack = [];
    this.redoStack = [];
    this.current = null;
    this.erasing = null;
    this.selRect = null;
    this.editingId = null;
    this.clearSelection();
    if (!keepView) this.view = { x: 0, y: 0, s: 1 };
    this.onHistory();
    this.invalidate();
  }

  getContent(): NoteContent {
    return { v: 1, strokes: this.strokes, texts: this.texts };
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }
  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }
  get busy(): boolean {
    return this.current !== null || this.erasing !== null || this.selRect !== null || this.editingId !== null;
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
    this.view = { x: 0, y: 0, s: 1 };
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
    this.viewChanged();
  }

  // ───────── Trazos ─────────

  beginStroke(sx: number, sy: number, pressure: number): void {
    const [x, y] = this.toWorld(sx, sy);
    const tool = this.tool === 'highlighter' ? 'highlighter' : 'pen';
    this.current = {
      id: uuid(),
      tool,
      color: this.color,
      width: tool === 'highlighter' ? this.width * 5 : this.width,
      pts: [round(x), round(y), round2(pressure)],
    };
    this.liveDirty = true;
    this.schedule();
  }

  extendStroke(sx: number, sy: number, pressure: number): void {
    const s = this.current;
    if (!s) return;
    const [x, y] = this.toWorld(sx, sy);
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
    if (!s) return;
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
    this.liveDirty = true;
    this.schedule();
  }

  // ───────── Borrador (borra trazos completos) ─────────

  beginErase(sx: number, sy: number): void {
    this.erasing = [];
    this.eraseAt(sx, sy);
  }

  eraseAt(sx: number, sy: number): void {
    if (!this.erasing) return;
    const [x, y] = this.toWorld(sx, sy);
    const r = 10 / this.view.s;
    let changed = false;
    for (let i = this.strokes.length - 1; i >= 0; i--) {
      const s = this.strokes[i];
      if (hits(s, this.bbox(s), x, y, r)) {
        this.strokes.splice(i, 1);
        this.erasing.push({ stroke: s, index: i });
        changed = true;
      }
    }
    if (changed) {
      this.baseDirty = true;
      this.schedule();
    }
  }

  endErase(): void {
    const items = this.erasing;
    this.erasing = null;
    if (items && items.length) this.push({ kind: 'remove', items });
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

  /** Selecciona los trazos que tengan algún punto dentro del rectángulo. */
  endSelect(): void {
    const r = this.selRect;
    this.selRect = null;
    if (!r) return;
    const [ax, ay] = this.toWorld(Math.min(r.x0, r.x1), Math.min(r.y0, r.y1));
    const [bx, by] = this.toWorld(Math.max(r.x0, r.x1), Math.max(r.y0, r.y1));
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

  cancelSelect(): void {
    this.selRect = null;
    this.liveDirty = true;
    this.schedule();
  }

  clearSelection(): void {
    if (!this.selection.size) return;
    this.selection.clear();
    this.liveDirty = true;
    this.schedule();
    this.onSelection();
  }

  get selectionCount(): number {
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
    const items = this.takeSelection();
    if (items.length) this.push({ kind: 'remove', items });
  }

  /**
   * Imagen de la selección para el OCR: trazos negros sobre blanco, sin
   * presión ni colores, a una escala cómoda para Tesseract.
   */
  renderSelectionForOcr(): HTMLCanvasElement | null {
    const b = this.selectionBox();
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
      if (s.tool === 'highlighter') continue;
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
    const b = this.selectionBox();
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
        break;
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
  if (s.tool === 'highlighter') return s.width;
  return s.width * (0.35 + pressure * 1.3);
}

function constantPressure(p: number[]): boolean {
  const first = p[2];
  for (let i = 5; i < p.length; i += 3) if (p[i] !== first) return false;
  return true;
}

function hits(s: Stroke, b: BBox, x: number, y: number, r: number): boolean {
  const rr = r + s.width / 2;
  if (x < b.minX - rr || x > b.maxX + rr || y < b.minY - rr || y > b.maxY + rr) return false;
  const p = s.pts;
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
