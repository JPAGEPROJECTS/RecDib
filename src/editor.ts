import { Board, SIZE_RANGE, TEXT_LINE, type SizedTool } from './board';
import { attachInput } from './input';
import { fingerDraws, penSeen, sessionId, setFingerDraws, uuid } from './device';
import { recognizeHandwriting } from './ocr';
import { getNote, getNoteMeta, overwriteNote, saveAsCopy, saveNote, watchNote } from './notes';
import {
  Recorder,
  canPlay,
  deleteRecording,
  formatDuration,
  listRecordings,
  loadRecordingBlobUrl,
  recordingSupported,
  uploadRecording,
} from './audio';
import { choose, h, icon, iconButton, relTime, toast } from './ui';
import { canShareFiles, downloadAllRecordings, downloadRecording, shareRecording } from './export';
import type { NoteMeta, NoteMode, RecordingRow, ShapeKind, TextBox, Tool } from './types';

const COLORS = ['#1b1b1f', '#e03131', '#1971c2', '#2f9e44', '#f08c00', '#ae3ec9'];
const AUTOSAVE_MS = 1500;
const SIZE_NAMES: Record<SizedTool, string> = {
  pen: 'Grosor del bolígrafo',
  highlighter: 'Grosor del resaltador',
  eraser: 'Tamaño del borrador',
  text: 'Tamaño de letra',
};
const SIZE_PRESETS: Record<SizedTool, number[]> = {
  pen: [2, 3, 5, 8, 14],
  highlighter: [10, 18, 28, 44],
  eraser: [12, 24, 48, 80],
  text: [18, 28, 40, 60],
};

type Status = 'saved' | 'dirty' | 'saving' | 'offline' | 'conflict';

export async function openEditor(root: HTMLElement, noteId: string, goBack: () => void): Promise<() => void> {
  const note = await getNote(noteId);
  let baseVersion = note.version;
  let title = note.title;

  // Contadores de cambios: lo que hay en pantalla vs. lo último guardado.
  let changeSeq = 0;
  let savedSeq = 0;
  const dirty = () => changeSeq !== savedSeq;

  let saving = false;
  /** Hay una versión más nueva en el servidor y aún no se decidió qué hacer. */
  let remoteNewer: NoteMeta | null = null;
  let saveTimer = 0;
  let retryTimer = 0;
  let disposed = false;

  const board = new Board();
  board.setContent(note.content);

  // ───────── Barra de herramientas ─────────
  const statusEl = h('span', { class: 'status', role: 'status', 'aria-live': 'polite' });
  const titleInput = h('input', {
    class: 'title-input',
    value: title,
    'aria-label': 'Título de la nota',
    maxlength: 120,
    enterkeyhint: 'done',
  });
  titleInput.addEventListener('input', () => {
    title = titleInput.value.trim() || 'Sin título';
    markChanged();
  });
  titleInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') titleInput.blur();
  });

  const toolButtons = new Map<Tool, HTMLButtonElement>();
  const toolBtn = (t: Tool, ico: string, label: string, order: number) => {
    const b = iconButton(ico, label, () => {
      // Tocar la herramienta ya elegida abre su tamaño.
      if (board.tool === t && (t in SIZE_RANGE || t === 'shape')) togglePanel('size');
      else {
        setTool(t);
        // Al elegir formas se muestra qué forma dibujar.
        if (t === 'shape' && sizePanel.hidden) togglePanel('size');
      }
    }, 'tool');
    b.style.order = String(order);
    toolButtons.set(t, b);
    return b;
  };

  const undoBtn = iconButton('undo', 'Deshacer', () => board.undo());
  const redoBtn = iconButton('redo', 'Rehacer', () => board.redo());
  undoBtn.style.order = '40';
  redoBtn.style.order = '41';

  const recBtn = h('button', { class: 'ib rec', type: 'button', 'aria-label': 'Grabar audio', title: 'Grabar audio' });
  recBtn.style.order = '50';
  recBtn.innerHTML = icon('mic');
  recBtn.addEventListener('click', () => void toggleRecording());
  if (!recordingSupported()) {
    recBtn.disabled = true;
    recBtn.title = 'Este navegador no permite grabar audio';
  }

  const colorWrap = h('div', { class: 'swatches', role: 'group', 'aria-label': 'Color' });
  colorWrap.style.order = '20';
  for (const c of COLORS) {
    const b = h('button', {
      class: 'swatch',
      type: 'button',
      'aria-label': `Color ${c}`,
      onclick: () => {
        board.color = c;
        if (edit) restyleText();
        else if (board.tool !== 'pen' && board.tool !== 'highlighter' && board.tool !== 'text' && board.tool !== 'shape') setTool('pen');
        refresh();
      },
    });
    b.style.setProperty('--c', c);
    b.dataset.color = c;
    colorWrap.append(b);
  }

  // Tamaño de la herramienta actual: muestra un punto del tamaño elegido.
  const sizeBtn = h('button', { class: 'ib size-btn', type: 'button', 'aria-label': 'Tamaño', title: 'Tamaño' });
  sizeBtn.style.order = '30';
  sizeBtn.addEventListener('click', () => togglePanel('size'));

  const recsBtn = iconButton('list', 'Grabaciones', () => togglePanel('recs'));
  recsBtn.style.order = '51';
  const fitBtn = iconButton('fit', 'Restablecer vista', () => board.resetView());
  fitBtn.style.order = '60';
  const settingsBtn = iconButton('settings', 'Ajustes', () => togglePanel('settings'));
  settingsBtn.style.order = '61';
  const backBtn = iconButton('back', 'Volver a las notas', () => void leave());
  backBtn.style.order = '0';
  titleInput.style.order = '1';
  statusEl.style.order = '70';

  const moreBtn = iconButton('more', 'Más herramientas', () => {
    const open = !bar.classList.contains('open');
    bar.classList.toggle('open', open);
    moreBtn.setAttribute('aria-expanded', String(open));
    if (!open) closePanels();
  }, 'more');
  moreBtn.style.order = '99';

  // tb-main: siempre visible (en teléfono, barra inferior compacta).
  // tb-extra: en teléfono se pliega en una hoja que abre "⋯"; en tablet y
  // escritorio todo queda en línea (display: contents + order).
  const main = h(
    'div',
    { class: 'tb-main' },
    backBtn,
    toolBtn('pen', 'pen', 'Bolígrafo', 10),
    toolBtn('text', 'type', 'Texto', 12),
    toolBtn('eraser', 'eraser', 'Borrador', 13),
    undoBtn,
    recBtn,
    statusEl,
    moreBtn,
  );
  const extra = h(
    'div',
    { class: 'tb-extra' },
    titleInput,
    toolBtn('highlighter', 'highlighter', 'Resaltador', 11),
    toolBtn('select', 'select', 'Seleccionar y mover', 14),
    toolBtn('shape', 'shapes', 'Formas y líneas rectas', 16),
    toolBtn('pan', 'hand', 'Desplazar la vista', 15),
    colorWrap,
    sizeBtn,
    redoBtn,
    recsBtn,
    fitBtn,
    settingsBtn,
  );
  const bar = h('div', { class: 'toolbar', role: 'toolbar', 'aria-label': 'Herramientas' }, main, extra);

  const banner = h('div', { class: 'banner', hidden: true, role: 'alert' });
  const recsPanel = h('div', { class: 'panel', hidden: true, 'aria-label': 'Grabaciones' });
  const settingsPanel = h('div', { class: 'panel', hidden: true, 'aria-label': 'Ajustes' });
  const sizePanel = h('div', { class: 'panel size-panel', hidden: true, 'aria-label': 'Tamaño' });
  // Barra para pasar de hoja en el cuaderno: ‹ Página 2 de 3 ›
  const pageLabel = h('span', { class: 'page-ind', 'aria-live': 'polite' });
  const prevPage = iconButton('back', 'Página anterior', () => board.flipPage(-1));
  const nextPage = iconButton('back', 'Página siguiente', () => board.flipPage(1), 'flip-next');
  const pageInd = h('div', { class: 'page-nav', hidden: true, role: 'group', 'aria-label': 'Páginas' }, prevPage, pageLabel, nextPage);

  // Barra flotante de la selección: pasar a texto o borrar.
  const convertBtn = h('button', { class: 'btn primary', type: 'button', html: `${icon('textScan')}<span>Pasar a texto</span>` });
  convertBtn.addEventListener('click', () => void convertSelection());
  const selBar = h(
    'div',
    { class: 'selbar', hidden: true, role: 'toolbar', 'aria-label': 'Selección' },
    convertBtn,
    iconButton('trash', 'Borrar selección', () => board.deleteSelection()),
    iconButton('x', 'Quitar selección', () => board.clearSelection()),
  );

  const stage = h('div', { class: 'stage' }, board.el, pageInd, selBar, banner, recsPanel, settingsPanel, sizePanel);
  const screen = h('div', { class: 'editor' }, bar, stage);
  root.replaceChildren(screen);

  // Mientras se edita un texto, tocar la barra no le quita el foco (no se cierra el teclado).
  bar.addEventListener('mousedown', (e) => {
    if (edit && (e.target as HTMLElement).closest('button')) e.preventDefault();
  });

  function setTool(t: Tool): void {
    if (t !== 'select') board.clearSelection();
    if (edit && t !== 'text') closeText();
    board.tool = t;
    if (!sizePanel.hidden) {
      if (t in SIZE_RANGE || t === 'shape') renderSize();
      else closePanels();
    }
    // En teléfono, al elegir herramienta se cierra la hoja para dejar libre el lienzo.
    bar.classList.remove('open');
    moreBtn.setAttribute('aria-expanded', 'false');
    refresh();
  }

  // ───────── Texto escrito con teclado ─────────

  let edit: { before: TextBox | null; draft: TextBox; ta: HTMLTextAreaElement } | null = null;
  /** El toque que cerró un editor de texto no debe abrir otro. */
  let justClosed = false;

  function openText(existing: TextBox | null, x: number, y: number): void {
    if (edit) closeText();
    const draft: TextBox = existing
      ? { ...existing }
      : { id: uuid(), x, y, text: '', size: board.sizes.text, color: board.color };
    const ta = h('textarea', {
      class: 'text-edit',
      rows: 1,
      spellcheck: 'true',
      autocapitalize: 'sentences',
      'aria-label': 'Texto',
      enterkeyhint: 'enter',
    });
    ta.value = draft.text;
    edit = { before: existing ? { ...existing } : null, draft, ta };
    board.setEditing(draft.id);
    ta.addEventListener('input', () => {
      draft.text = ta.value;
      layoutText();
    });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
        e.preventDefault();
        closeText();
      }
    });
    stage.append(ta);
    layoutText();
    ta.focus({ preventScroll: true });
    if (existing) ta.setSelectionRange(ta.value.length, ta.value.length);
  }

  /** Coloca el editor encima del texto, con el mismo tamaño que tendrá en el lienzo. */
  function layoutText(): void {
    if (!edit) return;
    const { draft, ta } = edit;
    const [sx, sy] = board.toScreen(draft.x, draft.y);
    const fs = draft.size * board.zoom;
    // iOS hace zoom en campos de menos de 16 px: se escribe a 16 px y se escala.
    const k = fs < 16 ? fs / 16 : 1;
    ta.style.left = `${sx}px`;
    ta.style.top = `${sy}px`;
    ta.style.color = draft.color;
    ta.style.fontSize = `${fs / k}px`;
    ta.style.lineHeight = String(TEXT_LINE);
    ta.style.transform = k < 1 ? `scale(${k})` : '';
    const w = board.textSize({ ...draft, text: draft.text || 'M' }).w * board.zoom;
    ta.style.width = `${Math.max(w / k + fs / k, 4 * (fs / k))}px`;
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight}px`;
  }

  function restyleText(): void {
    if (!edit) return;
    edit.draft.color = board.color;
    edit.draft.size = board.sizes.text;
    layoutText();
  }

  function closeText(commit = true): void {
    if (!edit) return;
    const { before, draft, ta } = edit;
    edit = null;
    board.setEditing(null);
    ta.remove();
    if (commit) board.commitText(before, { ...draft, text: draft.text.replace(/\s+$/, '') });
  }

  // ───────── Selección y "Pasar a texto" (Tesseract) ─────────

  function placeSelBar(): void {
    const box = board.selectionScreenBox();
    selBar.hidden = !box;
    if (!box) return;
    // "Pasar a texto" solo tiene sentido con escritura a mano seleccionada.
    convertBtn.hidden = !board.selectedStrokeCount;
    const sw = stage.clientWidth;
    const bw = selBar.offsetWidth;
    const bh = selBar.offsetHeight;
    const x = Math.min(Math.max(8, (box.minX + box.maxX) / 2 - bw / 2), sw - bw - 8);
    // Encima de la selección; si no cabe, debajo.
    let y = box.minY - bh - 14;
    if (y < 8) y = Math.min(box.maxY + 14, stage.clientHeight - bh - 8);
    selBar.style.left = `${x}px`;
    selBar.style.top = `${Math.max(8, y)}px`;
  }

  async function convertSelection(): Promise<void> {
    const img = board.renderSelectionForOcr();
    if (!img) return;
    const label = convertBtn.innerHTML;
    convertBtn.disabled = true;
    let text: string;
    try {
      text = await recognizeHandwriting(img, (pct, phase) => {
        convertBtn.textContent = `${phase}… ${pct}%`;
      });
    } catch (err) {
      console.error(err);
      toast('No se pudo reconocer. La primera vez hace falta conexión para descargar el idioma español.', 5000);
      return;
    } finally {
      convertBtn.disabled = false;
      convertBtn.innerHTML = label;
    }
    const res = await ocrDialog(text);
    if (res.action === 'replace') {
      if (board.convertSelection(res.text)) toast('Escritura convertida en texto. Puedes deshacerlo.');
    } else if (res.action === 'copy') {
      try {
        await navigator.clipboard.writeText(res.text);
        toast('Texto copiado.');
      } catch {
        toast('No se pudo copiar.');
      }
    }
  }

  /** Muestra lo reconocido en un cuadro editable antes de usarlo. */
  function ocrDialog(text: string): Promise<{ action: 'replace' | 'copy' | 'cancel'; text: string }> {
    return new Promise((resolve) => {
      const dlg = h('dialog', { class: 'dlg' });
      const ta = h('textarea', { class: 'ocr-text', rows: 5, 'aria-label': 'Texto reconocido', spellcheck: 'true' });
      ta.value = text;
      const done = (action: 'replace' | 'copy' | 'cancel') => {
        dlg.close();
        dlg.remove();
        resolve({ action, text: ta.value.trim() });
      };
      const replace = h('button', { class: 'btn primary', type: 'button', onclick: () => done('replace') }, 'Reemplazar la escritura por este texto');
      const copy = h('button', { class: 'btn', type: 'button', onclick: () => done('copy') }, 'Copiar texto');
      const sync = () => {
        replace.disabled = copy.disabled = !ta.value.trim();
      };
      ta.addEventListener('input', sync);
      sync();
      dlg.append(
        h('h2', {}, 'Texto reconocido'),
        h(
          'p',
          {},
          text
            ? 'Revisa y corrige antes de usarlo: el reconocimiento de letra a mano puede fallar.'
            : 'No se reconoció texto. Puedes escribirlo tú aquí.',
        ),
        ta,
        h('div', { class: 'dlg-actions' }, replace, copy, h('button', { class: 'btn plain', type: 'button', onclick: () => done('cancel') }, 'Cancelar')),
      );
      dlg.addEventListener('cancel', (e) => {
        e.preventDefault();
        done('cancel');
      });
      document.body.append(dlg);
      dlg.showModal();
    });
  }

  function refresh(): void {
    for (const [t, b] of toolButtons) b.setAttribute('aria-pressed', String(board.tool === t));
    for (const b of colorWrap.children) {
      (b as HTMLElement).setAttribute('aria-pressed', String((b as HTMLElement).dataset.color === board.color));
    }
    const st = sizedTool();
    const v = board.sizes[st];
    const [, hi] = SIZE_RANGE[st];
    sizeBtn.style.setProperty('--d', `${Math.round(4 + (v / hi) * 18)}px`);
    sizeBtn.dataset.kind = st;
    sizeBtn.title = `${SIZE_NAMES[st]}: ${v}`;
    sizeBtn.setAttribute('aria-label', `${SIZE_NAMES[st]}: ${v}`);
    const shapeBtn = toolButtons.get('shape');
    if (shapeBtn) shapeBtn.innerHTML = icon(board.shapeKind);
    undoBtn.disabled = !board.canUndo;
    redoBtn.disabled = !board.canRedo;
    board.el.dataset.tool = board.tool;
  }

  function setStatus(s: Status): void {
    const text: Record<Status, string> = {
      saved: 'Guardado',
      dirty: 'Sin guardar',
      saving: 'Guardando…',
      offline: 'Sin conexión',
      conflict: 'Conflicto',
    };
    statusEl.textContent = text[s];
    statusEl.dataset.s = s;
  }

  /** Herramienta cuyo tamaño muestra el control (con mano o selección: el bolígrafo). */
  function sizedTool(): SizedTool {
    const t = board.tool;
    return t === 'pen' || t === 'highlighter' || t === 'eraser' || t === 'text' ? t : 'pen';
  }

  function updatePageInd(): void {
    const p = board.currentPage();
    pageInd.hidden = p === null;
    if (p === null) return;
    const n = board.pageCount;
    pageLabel.textContent = `Página ${p} de ${n}`;
    prevPage.disabled = p <= 1;
    nextPage.disabled = p >= n;
  }

  board.onHistory = refresh;
  board.onChange = () => {
    markChanged();
    updatePageInd();
  };
  board.onSelection = () => requestAnimationFrame(placeSelBar);
  board.onView = () => {
    layoutText();
    placeSelBar();
    updatePageInd();
  };
  updatePageInd();
  refresh();
  setStatus('saved');

  // ───────── Guardado y conflictos ─────────

  function markChanged(): void {
    changeSeq++;
    setStatus(remoteNewer ? 'conflict' : 'dirty');
    clearTimeout(saveTimer);
    // Con un cambio remoto pendiente no se autoguarda: se avisa antes de sobrescribir.
    if (!remoteNewer) saveTimer = window.setTimeout(() => void save(), AUTOSAVE_MS);
  }

  async function save(): Promise<boolean> {
    clearTimeout(saveTimer);
    if (!dirty()) return true;
    if (saving) {
      saveTimer = window.setTimeout(() => void save(), 400);
      return false;
    }
    if (remoteNewer) return resolveConflict(remoteNewer);
    saving = true;
    setStatus('saving');
    const seq = changeSeq;
    try {
      const r = await saveNote(noteId, baseVersion, title, board.getContent());
      if (r.ok) {
        baseVersion = r.meta.version;
        savedSeq = seq;
        setStatus(dirty() ? 'dirty' : 'saved');
        if (dirty()) saveTimer = window.setTimeout(() => void save(), AUTOSAVE_MS);
        return true;
      }
      saving = false;
      return await resolveConflict(r.remote);
    } catch (err) {
      console.error(err);
      setStatus('offline');
      clearTimeout(retryTimer);
      retryTimer = window.setTimeout(() => void save(), 8000);
      return false;
    } finally {
      saving = false;
    }
  }

  function showBanner(meta: NoteMeta): void {
    banner.hidden = false;
    banner.replaceChildren(
      h('span', {}, `Esta nota se modificó en ${meta.updated_by_label ?? 'otro dispositivo'} (${relTime(meta.updated_at)}).`),
      h('button', { class: 'btn primary', type: 'button', onclick: () => void resolveConflict(meta) }, 'Resolver'),
    );
  }

  function hideBanner(): void {
    banner.hidden = true;
    banner.replaceChildren();
  }

  async function reloadFromServer(): Promise<void> {
    const fresh = await getNote(noteId);
    closeText(false);
    baseVersion = fresh.version;
    title = fresh.title;
    titleInput.value = fresh.title;
    board.setContent(fresh.content, true);
    void loadPageMarks();
    savedSeq = changeSeq;
    remoteNewer = null;
    hideBanner();
    setStatus('saved');
  }

  let resolving: Promise<boolean> | null = null;

  /** Pregunta qué hacer cuando el servidor tiene una versión más nueva. */
  function resolveConflict(remote: NoteMeta | null): Promise<boolean> {
    if (resolving) return resolving;
    resolving = (async () => {
      clearTimeout(saveTimer);
      if (!remote) {
        toast('La nota se borró en otro dispositivo.');
        const keep = await choose(
          'La nota ya no existe',
          'Se borró desde otro dispositivo. ¿Guardar lo que tienes como una nota nueva?',
          [
            { label: 'Guardar como nota nueva', value: true, kind: 'primary' },
            { label: 'Descartar', value: false, kind: 'danger' },
          ],
          true,
        );
        if (keep) {
          const copy = await saveAsCopy(title, board.getContent());
          savedSeq = changeSeq;
          location.hash = `#/note/${copy.id}`;
        } else {
          savedSeq = changeSeq;
          goBack();
        }
        return keep;
      }

      remoteNewer = remote;
      setStatus('conflict');
      const who = remote.updated_by_label ?? 'otro dispositivo';
      const pick = await choose(
        'La nota cambió en otro dispositivo',
        `Se guardó una versión más nueva desde ${who} (${relTime(remote.updated_at)}). ` +
          'Si guardas ahora, esa versión se sobrescribirá. ¿Qué quieres hacer?',
        [
          { label: 'Cargar la otra versión', value: 'load' as const, kind: 'primary' },
          { label: 'Guardar la mía como copia', value: 'copy' as const },
          { label: 'Sobrescribir con la mía', value: 'overwrite' as const, kind: 'danger' },
          { label: 'Decidir más tarde', value: 'later' as const },
        ],
        'later',
      );
      try {
        if (pick === 'load') {
          await reloadFromServer();
          toast(`Cargada la versión de ${who}.`);
          return true;
        }
        if (pick === 'copy') {
          const copy = await saveAsCopy(`${title} (copia)`, board.getContent());
          await reloadFromServer();
          toast(`Tu versión se guardó como «${copy.title}».`);
          return true;
        }
        if (pick === 'overwrite') {
          const seq = changeSeq;
          const meta = await overwriteNote(noteId, title, board.getContent());
          baseVersion = meta.version;
          savedSeq = seq;
          remoteNewer = null;
          hideBanner();
          setStatus(dirty() ? 'dirty' : 'saved');
          return true;
        }
        showBanner(remote);
        return false;
      } catch (err) {
        console.error(err);
        toast('No se pudo completar: revisa la conexión.');
        showBanner(remote);
        return false;
      }
    })().finally(() => {
      resolving = null;
    });
    return resolving;
  }

  /** Llega una versión nueva guardada por otro dispositivo o pestaña. */
  function onRemote(meta: NoteMeta): void {
    if (disposed || meta.updated_by_device === sessionId || meta.version <= baseVersion) return;
    if (!dirty() && !board.busy && !saving) {
      // Sin cambios locales: se actualiza sin riesgo.
      void reloadFromServer().then(() => toast(`Actualizada desde ${meta.updated_by_label ?? 'otro dispositivo'}.`));
      return;
    }
    remoteNewer = meta;
    clearTimeout(saveTimer);
    setStatus('conflict');
    showBanner(meta);
  }

  async function checkRemote(): Promise<void> {
    try {
      const meta = await getNoteMeta(noteId);
      if (!meta) void resolveConflict(null);
      else onRemote(meta);
    } catch {
      /* sin conexión: se reintentará */
    }
  }

  const unwatch = watchNote(noteId, onRemote);

  // Al volver a la app (el teléfono pudo dormir y perder el canal en vivo).
  const onVisible = () => {
    if (document.visibilityState === 'visible') void checkRemote();
    else if (dirty()) void save();
  };
  const onOnline = () => {
    void checkRemote().then(() => void save());
  };
  const onBeforeUnload = (e: BeforeUnloadEvent) => {
    if (dirty() || recorder.recording) {
      e.preventDefault();
      e.returnValue = '';
    }
  };
  const onKey = (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || document.querySelector('dialog[open]')) return;
    if (board.selectionCount && (e.key === 'Delete' || e.key === 'Backspace')) {
      board.deleteSelection();
      e.preventDefault();
      return;
    }
    if (e.key === 'Escape') board.clearSelection();
    const mod = e.ctrlKey || e.metaKey;
    if (!mod && board.noteMode === 'notebook') {
      const dir = { PageDown: 1, ArrowRight: 1, PageUp: -1, ArrowLeft: -1 }[e.key] as 1 | -1 | undefined;
      if (dir) {
        board.flipPage(dir);
        e.preventDefault();
        return;
      }
    }
    if (!mod) return;
    const k = e.key.toLowerCase();
    if (k === 'z' && !e.shiftKey) board.undo();
    else if ((k === 'z' && e.shiftKey) || k === 'y') board.redo();
    else if (k === 's') void save();
    else return;
    e.preventDefault();
  };
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('online', onOnline);
  window.addEventListener('beforeunload', onBeforeUnload);
  window.addEventListener('keydown', onKey);

  const detachInput = attachInput(board, {
    onPointerDown: () => {
      justClosed = false;
      if (edit) {
        closeText();
        justClosed = board.tool === 'text';
      }
    },
    onTextTap: (x, y) => {
      if (justClosed) {
        justClosed = false;
        return;
      }
      const hit = board.textAt(x, y);
      if (hit) return openText(hit, 0, 0);
      const size = board.sizes.text;
      const [wx, wy] = board.toWorld(x, y);
      // El toque queda a la altura de la primera línea.
      openText(null, Math.round(wx), Math.round(wy - (size * TEXT_LINE) / 2));
    },
    onTwoFingerTap: () => {
      if (edit) return;
      if (board.canUndo) {
        board.undo();
        toast('Deshecho', 1200);
      }
    },
    onThreeFingerTap: () => {
      if (edit) return;
      if (board.canRedo) {
        board.redo();
        toast('Rehecho', 1200);
      }
    },
    onPenDetected: () => {
      toast('Stylus detectado: los dedos ahora mueven y hacen zoom. Cámbialo en Ajustes.', 5000);
      renderSettings();
    },
  });

  // ───────── Paneles ─────────

  function closePanels(): void {
    recsPanel.hidden = true;
    settingsPanel.hidden = true;
    sizePanel.hidden = true;
    recsBtn.setAttribute('aria-pressed', 'false');
    settingsBtn.setAttribute('aria-pressed', 'false');
    sizeBtn.setAttribute('aria-pressed', 'false');
  }

  function togglePanel(which: 'recs' | 'settings' | 'size'): void {
    const panel = which === 'recs' ? recsPanel : which === 'size' ? sizePanel : settingsPanel;
    const wasOpen = !panel.hidden;
    closePanels();
    if (wasOpen) return;
    // En teléfono, la hoja de herramientas se cierra para dejar ver el panel.
    bar.classList.remove('open');
    moreBtn.setAttribute('aria-expanded', 'false');
    panel.hidden = false;
    (which === 'recs' ? recsBtn : which === 'size' ? sizeBtn : settingsBtn).setAttribute('aria-pressed', 'true');
    if (which === 'recs') void renderRecordings();
    else if (which === 'size') renderSize();
    else renderSettings();
  }

  /** Control de tamaño: vista previa a la escala actual, deslizador y tamaños rápidos. */
  const SHAPES: [ShapeKind, string][] = [
    ['line', 'Línea recta'],
    ['arrow', 'Flecha'],
    ['rect', 'Rectángulo'],
    ['ellipse', 'Elipse o círculo'],
    ['triangle', 'Triángulo'],
  ];

  function renderSize(): void {
    const t = sizedTool();
    const [lo, hi] = SIZE_RANGE[t];
    const preview = h('div', { class: 'size-preview' });
    const dot = h('div', { class: `size-dot ${t}` });
    preview.append(dot);
    const value = h('output', { class: 'size-value' });
    const range = h('input', { type: 'range', min: lo, max: hi, step: 1, 'aria-label': SIZE_NAMES[t] });
    range.value = String(board.sizes[t]);
    const presets = h('div', { class: 'size-presets' });
    const paint = () => {
      const v = board.sizes[t];
      const z = board.zoom;
      // El borrador se mide en pantalla; lo demás se ve tal cual a este zoom.
      const d = t === 'eraser' ? v : v * z;
      const shown = Math.min(110, Math.max(2, d));
      if (t === 'text') {
        dot.textContent = 'Aa';
        dot.style.fontSize = `${Math.min(90, v * z)}px`;
        dot.style.color = board.color;
      } else {
        dot.style.width = dot.style.height = `${shown}px`;
        dot.style.background = t === 'eraser' ? '' : board.color;
      }
      value.textContent = t === 'eraser' ? `${v} px` : `${v}${z !== 1 ? ` · zoom ${Math.round(z * 100)} %` : ''}`;
      range.value = String(v);
      for (const b of presets.children) {
        (b as HTMLElement).setAttribute('aria-pressed', String((b as HTMLElement).dataset.v === String(v)));
      }
    };
    const set = (v: number) => {
      board.setSize(t, v);
      if (t === 'text' && edit) restyleText();
      paint();
      refresh();
    };
    range.addEventListener('input', () => set(Number(range.value)));
    for (const v of SIZE_PRESETS[t]) {
      const b = h('button', { class: 'btn size-preset', type: 'button', onclick: () => set(v) }, String(v));
      b.dataset.v = String(v);
      presets.append(b);
    }
    sizePanel.replaceChildren(panelHead(SIZE_NAMES[t]), preview, h('div', { class: 'size-row' }, range, value), presets);
    if (board.tool === 'shape') {
      const kinds = h('div', { class: 'shape-kinds', role: 'group', 'aria-label': 'Forma' });
      for (const [k, label] of SHAPES) {
        const b = iconButton(k, label, () => {
          board.setShape(k);
          renderSize();
          refresh();
        });
        b.setAttribute('aria-pressed', String(board.shapeKind === k));
        kinds.append(b);
      }
      const closed = board.shapeKind !== 'line' && board.shapeKind !== 'arrow';
      const fillBtn = (fill: boolean, label: string) =>
        h('button', {
          class: 'btn seg',
          type: 'button',
          disabled: !closed,
          'aria-pressed': String(closed && board.shapeFill === fill),
          onclick: () => {
            board.setShape(board.shapeKind, fill);
            renderSize();
          },
        }, label);
      // Las opciones de forma van primero; el grosor del borde, debajo.
      sizePanel.replaceChildren(
        panelHead('Formas'),
        kinds,
        h('div', { class: 'segmented', role: 'group', 'aria-label': 'Relleno' }, fillBtn(false, 'Sin relleno'), fillBtn(true, 'Con relleno')),
        h('p', { class: 'hint' }, closed ? 'Arrastra para dibujar la forma con el color elegido.' : 'Arrastra para trazar una recta; se ajusta sola a horizontal, vertical o 45°.'),
        h('h4', {}, 'Grosor del borde'),
        preview,
        h('div', { class: 'size-row' }, range, value),
        presets,
      );
    }
    if (t === 'eraser') {
      const modeBtn = (m: 'area' | 'stroke', label: string) =>
        h('button', {
          class: 'btn seg',
          type: 'button',
          'aria-pressed': String(board.eraserMode === m),
          onclick: () => {
            board.setEraserMode(m);
            renderSize();
          },
        }, label);
      sizePanel.append(
        h('h4', {}, 'Cómo borra'),
        h('div', { class: 'segmented', role: 'group', 'aria-label': 'Modo del borrador' }, modeBtn('area', 'Por área'), modeBtn('stroke', 'Por trazo')),
        h(
          'p',
          { class: 'hint' },
          board.eraserMode === 'area'
            ? 'Borra solo lo que toca el círculo, aunque parta un trazo.'
            : 'Borra el trazo o texto entero que toques.',
        ),
      );
    }
    paint();
  }

  const panelHead = (text: string) =>
    h('div', { class: 'panel-head' }, h('h3', {}, text), iconButton('x', 'Cerrar', closePanels, 'close'));

  function renderSettings(): void {
    const cb = h('input', { type: 'checkbox', id: 'finger-draw' });
    cb.checked = fingerDraws();
    cb.addEventListener('change', () => setFingerDraws(cb.checked));
    const modeBtn = (m: NoteMode, label: string) =>
      h('button', {
        class: 'btn seg',
        type: 'button',
        'aria-pressed': String(board.noteMode === m),
        onclick: () => {
          board.setMode(m);
          void loadPageMarks();
          renderSettings();
        },
      }, label);
    settingsPanel.replaceChildren(
      panelHead('Ajustes'),
      h('h4', {}, 'Tipo de nota'),
      h('div', { class: 'segmented', role: 'group', 'aria-label': 'Tipo de nota' }, modeBtn('notebook', 'Cuaderno'), modeBtn('canvas', 'Lienzo')),
      h('h4', {}, 'Entrada'),
      h('label', { class: 'check', for: 'finger-draw' }, cb, h('span', {}, 'Dibujar con el dedo')),
      h(
        'p',
        { class: 'hint' },
        penSeen()
          ? 'Se detectó un stylus en este dispositivo: el dedo solo mueve y hace zoom (rechazo de palma), salvo que actives la opción.'
          : 'No se ha detectado stylus: un dedo dibuja, dos dedos mueven y hacen zoom.',
      ),
      h('p', { class: 'hint' }, 'Toque rápido con dos dedos: deshacer. Con tres dedos: rehacer.'),
      h('p', { class: 'hint' }, 'Para mover algo: herramienta Seleccionar, toca el elemento (o rodea varios) y arrástralo.'),
      h('p', { class: 'hint' }, 'Ratón: arrastra con la rueda pulsada o con Espacio para mover; Ctrl + rueda para zoom.'),
    );
  }

  const blobUrls: string[] = [];

  async function renderRecordings(): Promise<void> {
    recsPanel.replaceChildren(panelHead('Grabaciones'), h('p', { class: 'hint' }, 'Cargando…'));
    let rows: RecordingRow[];
    try {
      rows = await listRecordings(noteId);
      setMarks(rows);
    } catch {
      recsPanel.replaceChildren(panelHead('Grabaciones'), h('p', { class: 'hint' }, 'No se pudieron cargar.'));
      return;
    }
    const shareable = canShareFiles();
    const items = rows.map((r) => {
      const playable = canPlay(r.mime_type);
      const slot = h('div', { class: 'rec-player' });
      const fmt = r.mime_type.split(';')[0].replace('audio/', '').toUpperCase();
      const play = h(
        'button',
        {
          class: 'btn',
          type: 'button',
          disabled: !playable,
          onclick: async () => {
            play.disabled = true;
            play.textContent = 'Cargando…';
            try {
              const url = await loadRecordingBlobUrl(r);
              blobUrls.push(url);
              const audio = h('audio', { controls: true, preload: 'auto', src: url });
              slot.replaceChildren(audio);
              void audio.play().catch(() => {});
            } catch {
              play.disabled = false;
              play.textContent = 'Reintentar';
            }
          },
        },
        'Reproducir',
      );
      slot.append(play);
      return h(
        'li',
        {},
        h(
          'div',
          { class: 'rec-meta' },
          r.page
            ? h('button', {
                class: 'page-chip',
                type: 'button',
                title: `Ir a la página ${r.page}`,
                onclick: () => {
                  if (board.noteMode !== 'notebook') return toast('Cambia a Cuaderno en Ajustes para ver las páginas.');
                  board.goToPage(r.page!);
                  if (matchMedia('(max-width: 640px)').matches) closePanels();
                },
              }, `Pág. ${r.page}`)
            : '',
          h('strong', {}, formatDuration(r.duration_ms ?? 0)),
          h('span', {}, ` · ${fmt} · ${r.device_label ?? ''} · ${relTime(r.created_at)}`),
        ),
        !playable && h('p', { class: 'hint warn' }, `Este navegador no reproduce ${fmt}.`),
        h(
          'div',
          { class: 'rec-actions' },
          slot,
          iconButton('download', 'Descargar grabación', async () => {
            try {
              await downloadRecording(r, title);
            } catch {
              toast('No se pudo descargar. Revisa la conexión.');
            }
          }),
          shareable &&
            iconButton('share', 'Compartir o guardar en Archivos', async () => {
              try {
                const res = await shareRecording(r, title);
                if (res === 'needs-tap') toast('Audio listo: toca «Compartir» otra vez.');
              } catch {
                toast('No se pudo compartir.');
              }
            }),
          iconButton('trash', 'Borrar grabación', async () => {
            const ok = await choose('¿Borrar la grabación?', 'No se puede deshacer.', [
              { label: 'Borrar', value: true, kind: 'danger' },
              { label: 'Cancelar', value: false },
            ], false);
            if (!ok) return;
            await deleteRecording(r).catch(() => toast('No se pudo borrar.'));
            void loadPageMarks();
            void renderRecordings();
          }),
        ),
      );
    });
    // Exportar todas a la vez (.zip) cuando hay más de una.
    let zipBtn: HTMLButtonElement | null = null;
    if (rows.length > 1) {
      const label = `${icon('download')}<span>Descargar todas (.zip)</span>`;
      const btn = h('button', { class: 'btn zip-all', type: 'button', html: label });
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await downloadAllRecordings(rows, title, (done, total) => {
            btn.textContent = `Preparando ${done}/${total}…`;
          });
        } catch {
          toast('No se pudo preparar el .zip. Revisa la conexión.');
        } finally {
          btn.disabled = false;
          btn.innerHTML = label;
        }
      });
      zipBtn = btn;
    }
    recsPanel.replaceChildren(
      panelHead('Grabaciones'),
      zipBtn ?? '',
      items.length ? h('ul', { class: 'rec-list' }, ...items) : h('p', { class: 'hint' }, 'Aún no hay grabaciones. Pulsa el micrófono para grabar.'),
    );
  }

  // ───────── Grabación ─────────

  const recorder = new Recorder();
  let recTick = 0;
  /** Página visible al empezar a grabar (modo cuaderno). */
  let recPage: number | null = null;

  function setMarks(rows: RecordingRow[]): void {
    const marks = new Map<number, number>();
    for (const r of rows) if (r.page) marks.set(r.page, (marks.get(r.page) ?? 0) + 1);
    board.setPageMarks(board.noteMode === 'notebook' ? marks : new Map());
    updatePageInd();
  }

  async function loadPageMarks(): Promise<void> {
    try {
      setMarks(await listRecordings(noteId));
    } catch {
      /* sin conexión: sin marcas */
    }
  }
  void loadPageMarks();

  async function toggleRecording(): Promise<void> {
    if (!recorder.recording) {
      try {
        await recorder.start();
      } catch (err) {
        toast(err instanceof Error && err.name !== 'NotAllowedError' ? err.message : 'Permite el acceso al micrófono para grabar.');
        return;
      }
      recPage = board.currentPage();
      if (recPage !== null) toast(`Grabando en la página ${recPage}.`);
      recBtn.classList.add('on');
      recBtn.setAttribute('aria-label', 'Detener grabación');
      recBtn.innerHTML = `${icon('stop')}<span class="rec-time">0:00</span>`;
      recTick = window.setInterval(() => {
        const t = recBtn.querySelector('.rec-time');
        if (t) t.textContent = formatDuration(recorder.elapsedMs);
      }, 500);
      return;
    }
    await stopRecording();
  }

  async function stopRecording(): Promise<void> {
    clearInterval(recTick);
    recBtn.classList.remove('on');
    recBtn.setAttribute('aria-label', 'Grabar audio');
    recBtn.innerHTML = icon('mic');
    const rec = await recorder.stop();
    recBtn.disabled = true;
    toast('Subiendo grabación…');
    try {
      await uploadRecording(noteId, rec, recPage);
      toast(recPage !== null ? `Grabación guardada en la página ${recPage}.` : 'Grabación guardada.');
      if (!recsPanel.hidden) void renderRecordings();
      else void loadPageMarks();
    } catch (err) {
      console.error(err);
      toast('No se pudo subir la grabación.');
    } finally {
      recBtn.disabled = false;
    }
  }

  // ───────── Salir ─────────

  async function leave(): Promise<void> {
    if (recorder.recording) await stopRecording();
    if (dirty()) {
      const ok = await save();
      if (!ok && dirty()) {
        const go = await choose(
          'Hay cambios sin guardar',
          'No se pudieron guardar. Si sales, se perderán.',
          [
            { label: 'Quedarme', value: false, kind: 'primary' },
            { label: 'Salir sin guardar', value: true, kind: 'danger' },
          ],
          false,
        );
        if (!go) return;
      }
    }
    goBack();
  }

  return () => {
    disposed = true;
    clearTimeout(saveTimer);
    clearTimeout(retryTimer);
    // Salida por el botón "atrás" del navegador: se intenta guardar y subir lo pendiente.
    if (recorder.recording) void stopRecording();
    if (dirty() && !remoteNewer) {
      void saveNote(noteId, baseVersion, title, board.getContent()).catch(() => {});
    }
    unwatch();
    detachInput();
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('beforeunload', onBeforeUnload);
    window.removeEventListener('keydown', onKey);
    blobUrls.forEach((u) => URL.revokeObjectURL(u));
  };
}
