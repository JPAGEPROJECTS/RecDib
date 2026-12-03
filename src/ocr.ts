import type { Worker } from 'tesseract.js';

/**
 * Reconocimiento de texto con Tesseract.js: corre en el navegador, sin
 * cuentas ni coste. La primera vez descarga el motor y el idioma español
 * (unos pocos MB, quedan en caché). Está pensado para texto impreso: con
 * letra a mano clara funciona aceptablemente; con cursiva comete errores.
 */
let workerP: Promise<Worker> | null = null;
let progressCb: ((pct: number, phase: string) => void) | null = null;

const PHASES: Record<string, string> = {
  'loading tesseract core': 'Cargando motor',
  'initializing tesseract': 'Iniciando',
  'loading language traineddata': 'Descargando español',
  'initializing api': 'Iniciando',
  'recognizing text': 'Reconociendo',
};

function getWorker(): Promise<Worker> {
  if (!workerP) {
    workerP = import('tesseract.js')
      .then(({ createWorker }) =>
        createWorker('spa', undefined, {
          logger: (m) => progressCb?.(Math.round((m.progress ?? 0) * 100), PHASES[m.status] ?? m.status),
        }),
      )
      .then(async (w) => {
        // PSM 6: un bloque de texto uniforme (lo normal en una selección).
        await w.setParameters({ tessedit_pageseg_mode: '6' as never, preserve_interword_spaces: '1' });
        return w;
      })
      .catch((err) => {
        workerP = null;
        throw err;
      });
  }
  return workerP;
}

export async function recognizeHandwriting(
  image: HTMLCanvasElement,
  onProgress?: (pct: number, phase: string) => void,
): Promise<string> {
  progressCb = onProgress ?? null;
  try {
    const w = await getWorker();
    const { data } = await w.recognize(image);
    return cleanup(data.text);
  } finally {
    progressCb = null;
  }
}

function cleanup(text: string): string {
  return text
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l, i, all) => l || (i > 0 && all[i - 1]))
    .join('\n')
    .trim();
}
