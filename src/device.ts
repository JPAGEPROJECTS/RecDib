/** UUID que también funciona fuera de contextos seguros (http en la red local). */
export function uuid(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto && window.isSecureContext) {
    return crypto.randomUUID();
  }
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Identifica esta pestaña abierta. Se guarda con cada versión de la nota para
 * distinguir "lo guardé yo" de "lo guardó otro dispositivo (u otra pestaña)".
 */
export const sessionId: string = uuid();

const ua = navigator.userAgent;
export const isIPadOS = /iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isIOS = /iPhone|iPod/.test(ua) || isIPadOS;

/** Nombre legible para avisos del tipo "cambiada en Tablet Android". */
export function deviceLabel(): string {
  if (/iPhone/.test(ua)) return 'iPhone';
  if (isIPadOS) return 'iPad';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Teléfono Android' : 'Tablet Android';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'PC Windows';
  if (/Linux/.test(ua)) return 'PC Linux';
  return 'Otro navegador';
}

// ── Detección de stylus ──
// Se recuerda por dispositivo: una vez que se usa el S Pen (o Apple Pencil),
// los dedos dejan de dibujar y solo mueven / hacen zoom (rechazo de palma).
const PEN_KEY = 'recdib.penSeen';
const FINGER_KEY = 'recdib.fingerDraw';

export function penSeen(): boolean {
  return localStorage.getItem(PEN_KEY) === '1';
}

export function markPenSeen(): void {
  localStorage.setItem(PEN_KEY, '1');
  localStorage.removeItem(FINGER_KEY);
}

/** ¿Dibujan los dedos? Por defecto sí, hasta que se detecte un pen. */
export function fingerDraws(): boolean {
  const pref = localStorage.getItem(FINGER_KEY);
  if (pref !== null) return pref === '1';
  return !penSeen();
}

export function setFingerDraws(on: boolean): void {
  localStorage.setItem(FINGER_KEY, on ? '1' : '0');
}
