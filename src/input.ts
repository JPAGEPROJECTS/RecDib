import type { Board } from './board';
import { fingerDraws, markPenSeen, penSeen } from './device';

/**
 * Reglas de entrada (Pointer Events):
 *  - Pen (S Pen, Apple Pencil, stylus): dibuja. Al detectarlo por primera vez
 *    se recuerda en el dispositivo y los dedos pasan a solo mover/zoom.
 *    Mientras el pen está apoyado se ignora cualquier toque (rechazo de palma).
 *  - Dedo: si dibuja (nunca hubo pen, o el usuario lo activó), un dedo dibuja
 *    y dos dedos mueven/hacen zoom (cancelando el trazo empezado).
 *    Si no dibuja: uno o dos dedos mueven, dos dedos hacen zoom.
 *  - Ratón: botón izquierdo dibuja; botón central, o espacio + arrastrar, mueve.
 *    Rueda = desplazar; Ctrl/⌘ + rueda (o pellizco del trackpad) = zoom.
 *  - Herramienta "mano": cualquier puntero mueve.
 */
export interface InputHooks {
  /** Primera vez que se ve un pen en este dispositivo. */
  onPenDetected: () => void;
  /** Cualquier puntero toca el lienzo (p. ej. para cerrar el editor de texto). */
  onPointerDown: () => void;
  /** Toque (sin arrastrar) con la herramienta de texto, en coordenadas del lienzo. */
  onTextTap: (x: number, y: number) => void;
  /** Toque rápido con dos dedos (deshacer). */
  onTwoFingerTap: () => void;
  /** Toque rápido con tres dedos (rehacer). */
  onThreeFingerTap: () => void;
}

/** Límites para que un toque con dos dedos no se confunda con mover o hacer zoom. */
const TAP_MAX_MS = 350; // desde el primer dedo hasta levantar el último
const TAP_SECOND_FINGER_MS = 200; // el segundo dedo debe llegar casi a la vez
const TAP_MAX_MOVE = 14; // px que puede moverse cada dedo

interface TouchPt {
  x: number;
  y: number;
}

export function attachInput(board: Board, hooks: InputHooks): () => void {
  const el = board.el;
  const touches = new Map<number, TouchPt>();

  /** Puntero que está dibujando o borrando ahora mismo. */
  let drawId: number | null = null;
  let drawType: string | null = null;
  let mode: 'draw' | 'erase' | 'select' | 'move' | 'text' | null = null;
  /** Punto donde empezó un toque con la herramienta de texto. */
  let tapStart: TouchPt = { x: 0, y: 0 };
  let tapMoved = false;

  /** Puntero (ratón/pen) arrastrando la vista. */
  let panId: number | null = null;
  let panLast: TouchPt = { x: 0, y: 0 };

  /** Posible toque con varios dedos: dónde empezó cada uno y si alguno se movió. */
  let multiTap: { start: number; maxFingers: number; moved: boolean; origin: Map<number, TouchPt> } | null = null;

  /** Gesto táctil de mover/zoom. */
  let gesture: { mid: TouchPt; dist: number } | null = null;
  /** Desplazamiento total del gesto táctil (para pasar hoja en el cuaderno). */
  let swipe: { dx: number; dy: number } | null = null;
  /** Rueda acumulada para pasar hoja en el cuaderno. */
  let wheelAcc = 0;
  let wheelLock = 0;

  let spaceDown = false;
  let penDown = false;
  /** Última actividad del pen (incluye pasar por encima sin tocar, como el S Pen). */
  let lastPenAt = -Infinity;
  const PALM_WINDOW_MS = 400;

  /** Captura el puntero; puede fallar si ya se soltó (no es grave). */
  const capture = (id: number) => {
    try {
      el.setPointerCapture(id);
    } catch {
      /* puntero ya inactivo */
    }
  };

  const pressureOf = (e: PointerEvent) =>
    e.pointerType === 'pen' ? (e.pressure > 0 ? e.pressure : 0.5) : 0.5;

  const isEraserButton = (e: PointerEvent) =>
    e.pointerType === 'pen' && ((e.buttons & 32) !== 0 || (e.buttons & 2) !== 0);

  function startDraw(e: PointerEvent, x: number, y: number): void {
    drawId = e.pointerId;
    drawType = e.pointerType;
    if (board.tool === 'eraser' || isEraserButton(e)) {
      mode = 'erase';
      board.beginErase(x, y);
    } else if (board.tool === 'select') {
      // Dentro de la selección se arrastra; fuera se selecciona otra cosa.
      if (board.selectionCount && board.inSelection(x, y)) {
        mode = 'move';
        board.beginMove(x, y);
      } else {
        mode = 'select';
        board.beginSelect(x, y);
      }
    } else if (board.tool === 'text') {
      mode = 'text';
      tapStart = { x, y };
      tapMoved = false;
    } else {
      mode = 'draw';
      board.beginStroke(x, y, pressureOf(e));
    }
  }

  function endDraw(cancel = false): void {
    if (mode === 'draw') {
      if (cancel) board.cancelStroke();
      else board.endStroke();
    } else if (mode === 'erase') {
      board.endErase();
    } else if (mode === 'select') {
      if (cancel) board.cancelSelect();
      else board.endSelect();
    } else if (mode === 'move') {
      // Un arrastre cancelado se queda donde está (se puede deshacer).
      board.endMove();
    } else if (mode === 'text') {
      if (!cancel && !tapMoved) hooks.onTextTap(tapStart.x, tapStart.y);
    }
    drawId = null;
    drawType = null;
    mode = null;
  }

  function gestureState(): { mid: TouchPt; dist: number } {
    const pts = [...touches.values()];
    if (pts.length === 1) return { mid: { ...pts[0] }, dist: 0 };
    const [a, b] = pts;
    return {
      mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      dist: Math.hypot(a.x - b.x, a.y - b.y),
    };
  }

  function onDown(e: PointerEvent): void {
    const [x, y] = board.local(e);
    hooks.onPointerDown();
    if (e.pointerType === 'touch') board.showCursor(null);

    if (e.pointerType === 'pen') {
      lastPenAt = performance.now();
      if (!penSeen()) {
        markPenSeen();
        hooks.onPenDetected();
      }
      penDown = true;
      multiTap = null;
      // El pen manda: se descarta cualquier gesto o trazo hecho con la palma.
      if (drawType === 'touch') endDraw(true);
      gesture = null;
    }

    if (e.pointerType === 'touch') {
      // Rechazo de palma: con el pen apoyado o recién usado, los toques no cuentan.
      if (penDown || performance.now() - lastPenAt < PALM_WINDOW_MS) return;
      touches.set(e.pointerId, { x, y });
      capture(e.pointerId);
      trackTapDown(e.pointerId, x, y);

      // Con texto o selección el dedo siempre puede tocar, escribir o arrastrar.
      const fingerDrawing = (fingerDraws() || board.tool === 'text' || board.tool === 'select') && board.tool !== 'pan';
      if (fingerDrawing && touches.size === 1 && drawId === null) {
        startDraw(e, x, y);
        return;
      }
      // Segundo dedo (o los dedos no dibujan): pasa a mover / zoom.
      if (drawType === 'touch') endDraw(true);
      gesture = gestureState();
      gestureFingers = touches.size;
      swipe ??= { dx: 0, dy: 0 };
      return;
    }

    // Ratón o pen.
    if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return;
    capture(e.pointerId);
    const wantsPan = board.tool === 'pan' || e.button === 1 || spaceDown;
    if (wantsPan) {
      panId = e.pointerId;
      panLast = { x, y };
      el.classList.add('panning');
      e.preventDefault();
      return;
    }
    if (drawId === null) startDraw(e, x, y);
  }

  let gestureFingers = 0;

  /** Al soltar en el cuaderno: deslizar de lado pasa de hoja; si no, la hoja vuelve a su sitio. */
  function endSwipe(): void {
    const sw = swipe;
    swipe = null;
    if (!sw || board.noteMode !== 'notebook' || !board.atPageFit) return;
    const w = board.el.clientWidth;
    if (Math.abs(sw.dx) > Math.min(90, w * 0.18) && Math.abs(sw.dx) > Math.abs(sw.dy) * 1.3) {
      if (board.flipPage(sw.dx < 0 ? 1 : -1)) return;
    }
    board.resetView();
  }

  function onMove(e: PointerEvent): void {
    if (e.pointerType === 'pen') lastPenAt = performance.now();
    if (e.pointerType === 'touch') {
      if (!touches.has(e.pointerId)) return;
      const [x, y] = board.local(e);
      touches.set(e.pointerId, { x, y });
      const o = multiTap?.origin.get(e.pointerId);
      if (o && Math.hypot(x - o.x, y - o.y) > TAP_MAX_MOVE) multiTap!.moved = true;
      if (drawId === e.pointerId) {
        feed(e);
        return;
      }
      if (gesture && touches.size >= 1) {
        const g = gestureState();
        board.panBy(g.mid.x - gesture.mid.x, g.mid.y - gesture.mid.y);
        if (swipe && touches.size === gestureFingers) {
          swipe.dx += g.mid.x - gesture.mid.x;
          swipe.dy += g.mid.y - gesture.mid.y;
        }
        if (gesture.dist > 0 && g.dist > 0) board.zoomAt(g.mid.x, g.mid.y, g.dist / gesture.dist);
        gesture = g;
      }
      return;
    }

    // Ratón o pen (también pasando por encima): círculo con el tamaño de la herramienta.
    const [hx, hy] = board.local(e);
    board.showCursor(panId === null ? hx : null, hy);

    if (panId === e.pointerId) {
      const [x, y] = board.local(e);
      board.panBy(x - panLast.x, y - panLast.y);
      panLast = { x, y };
      return;
    }
    if (drawId === e.pointerId) feed(e);
  }

  function trackTapDown(id: number, x: number, y: number): void {
    const now = performance.now();
    if (touches.size === 1) {
      multiTap = { start: now, maxFingers: 1, moved: false, origin: new Map([[id, { x, y }]]) };
    } else if (multiTap && now - multiTap.start <= TAP_SECOND_FINGER_MS) {
      multiTap.maxFingers = Math.max(multiTap.maxFingers, touches.size);
      multiTap.origin.set(id, { x, y });
    } else {
      // El segundo dedo llegó tarde (p. ej. tras dibujar): es un gesto, no un toque.
      multiTap = null;
    }
  }

  /** Usa los eventos agrupados para trazos fluidos con stylus de alta frecuencia. */
  function feed(e: PointerEvent): void {
    const list = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
    for (const ce of list.length ? list : [e]) {
      const [x, y] = board.local(ce);
      if (mode === 'erase') board.eraseAt(x, y);
      else if (mode === 'select') board.updateSelect(x, y);
      else if (mode === 'move') board.updateMove(x, y);
      else if (mode === 'text') tapMoved ||= Math.hypot(x - tapStart.x, y - tapStart.y) > 10;
      else board.extendStroke(x, y, pressureOf(ce));
    }
  }

  function onUp(e: PointerEvent): void {
    if (e.pointerType === 'pen') {
      penDown = false;
      lastPenAt = performance.now();
    }
    if (drawId === e.pointerId) endDraw(e.type === 'pointercancel' && drawType === 'touch');
    if (panId === e.pointerId) {
      panId = null;
      el.classList.remove('panning');
    }
    if (touches.delete(e.pointerId)) {
      gesture = touches.size ? gestureState() : null;
      gestureFingers = touches.size;
      if (!touches.size) endSwipe();
      if (e.type === 'pointercancel') multiTap = null;
      if (!touches.size && multiTap) {
        const t = multiTap;
        multiTap = null;
        const quick = !t.moved && performance.now() - t.start <= TAP_MAX_MS;
        if (quick && t.maxFingers === 2) hooks.onTwoFingerTap();
        else if (quick && t.maxFingers === 3) hooks.onThreeFingerTap();
      }
    }
  }

  function onWheel(e: WheelEvent): void {
    e.preventDefault();
    const [x, y] = board.local(e);
    // En trackpads el pellizco llega como rueda con ctrlKey.
    if (e.ctrlKey || e.metaKey) {
      board.zoomAt(x, y, Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0025)));
    } else if (board.atPageFit) {
      // Cuaderno con la hoja entera a la vista: la rueda pasa de hoja.
      const now = performance.now();
      if (now < wheelLock) return;
      wheelAcc += (e.deltaY || e.deltaX) * (e.deltaMode === 1 ? 16 : 1);
      if (Math.abs(wheelAcc) >= 100) {
        board.flipPage(wheelAcc > 0 ? 1 : -1);
        wheelAcc = 0;
        wheelLock = now + 350;
      }
    } else {
      const k = e.deltaMode === 1 ? 16 : 1;
      board.panBy(-e.deltaX * k, -e.deltaY * k);
    }
  }

  function onKey(e: KeyboardEvent): void {
    if (e.code !== 'Space') return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
    spaceDown = e.type === 'keydown';
    el.classList.toggle('pan-ready', spaceDown);
    if (spaceDown) e.preventDefault();
  }

  const prevent = (e: Event) => e.preventDefault();
  const onLeave = (e: PointerEvent) => {
    if (e.pointerType !== 'touch') board.showCursor(null);
  };

  el.addEventListener('pointerdown', onDown);
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerup', onUp);
  el.addEventListener('pointercancel', onUp);
  el.addEventListener('lostpointercapture', onUp);
  el.addEventListener('pointerleave', onLeave);
  el.addEventListener('wheel', onWheel, { passive: false });
  el.addEventListener('contextmenu', prevent);
  // iOS Safari: evita el zoom de página y la lupa al dibujar.
  el.addEventListener('touchstart', prevent, { passive: false });
  el.addEventListener('gesturestart', prevent);
  window.addEventListener('keydown', onKey);
  window.addEventListener('keyup', onKey);

  return () => {
    el.removeEventListener('pointerdown', onDown);
    el.removeEventListener('pointermove', onMove);
    el.removeEventListener('pointerup', onUp);
    el.removeEventListener('pointercancel', onUp);
    el.removeEventListener('lostpointercapture', onUp);
    el.removeEventListener('pointerleave', onLeave);
    el.removeEventListener('wheel', onWheel);
    el.removeEventListener('contextmenu', prevent);
    el.removeEventListener('touchstart', prevent);
    el.removeEventListener('gesturestart', prevent);
    window.removeEventListener('keydown', onKey);
    window.removeEventListener('keyup', onKey);
  };
}
