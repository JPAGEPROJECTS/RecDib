import { isIOS } from './device';
import { choose, toast } from './ui';

/** Evento de Chrome/Edge/Samsung Internet para ofrecer la instalación. */
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let deferred: BeforeInstallPromptEvent | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

export function initPwa(): void {
  window.addEventListener('beforeinstallprompt', (e) => {
    // Se guarda para mostrarlo desde nuestro botón "Instalar app".
    e.preventDefault();
    deferred = e as BeforeInstallPromptEvent;
    notify();
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    notify();
    toast('RecDib se instaló como app.');
  });
  // Solo en producción: en desarrollo la caché estorbaría al recargar cambios.
  if (import.meta.env.PROD && 'serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('Service worker:', err));
    });
  }
}

/** ¿Se está ejecutando ya como app instalada? */
export function isStandalone(): boolean {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

/**
 * Cómo se puede instalar aquí: 'prompt' (Android, escritorio), 'ios'
 * (iPhone/iPad: solo desde el menú Compartir) o null (ya instalada o el
 * navegador no lo permite).
 */
export function installMode(): 'prompt' | 'ios' | null {
  if (isStandalone()) return null;
  if (deferred) return 'prompt';
  if (isIOS) return 'ios';
  return null;
}

export function onInstallChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export async function install(): Promise<void> {
  const mode = installMode();
  if (mode === 'prompt' && deferred) {
    const ev = deferred;
    deferred = null;
    await ev.prompt();
    await ev.userChoice.catch(() => null);
    notify();
    return;
  }
  if (mode === 'ios') {
    await choose(
      'Instalar RecDib',
      'En iPhone y iPad: abre esta página en Safari, toca el botón Compartir (el cuadrado con la flecha hacia arriba) y elige «Añadir a pantalla de inicio». RecDib aparecerá con su icono y se abrirá a pantalla completa.',
      [{ label: 'Entendido', value: true, kind: 'primary' }],
      true,
    );
  }
}
