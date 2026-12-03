import './style.css';
import { configured, sb } from './supabase';
import { createNote, deleteNote, listNotes } from './notes';
import type { NoteMode } from './types';
import { openEditor } from './editor';
import { choose, h, icon, iconButton, relTime, toast } from './ui';
import { initPwa, install, installMode, onInstallChange } from './pwa';

initPwa();

const root = document.getElementById('app')!;
let dispose: (() => void) | null = null;

function cleanup(): void {
  dispose?.();
  dispose = null;
}

// ───────── Sin configurar ─────────

function renderSetup(): void {
  root.replaceChildren(
    h(
      'main',
      { class: 'center-card' },
      h('h1', {}, 'RecDib'),
      h('p', {}, 'Falta configurar Supabase. Copia .env.example a .env.local, rellena la URL y la anon key, y ejecuta supabase/schema.sql en tu proyecto.'),
    ),
  );
}

// ───────── Inicio de sesión ─────────

function renderAuth(): void {
  const email = h('input', { type: 'email', required: true, autocomplete: 'email', placeholder: 'correo@ejemplo.com', 'aria-label': 'Correo' });
  const pass = h('input', { type: 'password', required: true, minlength: 6, autocomplete: 'current-password', placeholder: 'Contraseña', 'aria-label': 'Contraseña' });
  const msg = h('p', { class: 'hint', role: 'status' });
  let mode: 'in' | 'up' = 'in';

  const submit = h('button', { class: 'btn primary', type: 'submit' }, 'Entrar');
  const switchBtn = h('button', { class: 'btn plain', type: 'button' }, 'Crear cuenta');
  switchBtn.addEventListener('click', () => {
    mode = mode === 'in' ? 'up' : 'in';
    submit.textContent = mode === 'in' ? 'Entrar' : 'Crear cuenta';
    switchBtn.textContent = mode === 'in' ? 'Crear cuenta' : 'Ya tengo cuenta';
    pass.autocomplete = mode === 'in' ? 'current-password' : 'new-password';
  });

  const form = h('form', { class: 'center-card' }, h('h1', {}, 'RecDib'), h('p', {}, 'Tus notas se sincronizan entre todos tus dispositivos.'), email, pass, submit, switchBtn, msg);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    submit.disabled = true;
    msg.textContent = '';
    const creds = { email: email.value.trim(), password: pass.value };
    const { error, data } = mode === 'in' ? await sb.auth.signInWithPassword(creds) : await sb.auth.signUp(creds);
    submit.disabled = false;
    if (error) msg.textContent = error.message;
    else if (mode === 'up' && !data.session) msg.textContent = 'Revisa tu correo para confirmar la cuenta.';
  });
  root.replaceChildren(form);
}

// ───────── Lista de notas ─────────

async function renderList(): Promise<void> {
  const grid = h('ul', { class: 'note-grid' });
  const newBtn = h('button', {
    class: 'btn primary',
    type: 'button',
    html: `${icon('plus')}<span>Nueva nota</span>`,
    onclick: async () => {
      const mode = await choose<NoteMode | null>(
        'Nueva nota',
        'Cuaderno: hojas con renglones una debajo de otra; cada grabación queda marcada en su página. Lienzo: espacio libre sin límites.',
        [
          { label: 'Cuaderno', value: 'notebook', kind: 'primary' },
          { label: 'Lienzo', value: 'canvas' },
          { label: 'Cancelar', value: null },
        ],
        null,
      );
      if (!mode) return;
      newBtn.disabled = true;
      try {
        const n = await createNote(mode);
        location.hash = `#/note/${n.id}`;
      } catch {
        toast('No se pudo crear la nota.');
        newBtn.disabled = false;
      }
    },
  });
  const signOut = h('button', { class: 'btn plain', type: 'button', onclick: () => void sb.auth.signOut() }, 'Salir');
  // "Instalar app": solo aparece si este navegador lo permite y aún no está instalada.
  const installBtn = h('button', {
    class: 'btn',
    type: 'button',
    html: `${icon('download')}<span>Instalar app</span>`,
    onclick: () => void install(),
  });
  const syncInstall = () => {
    installBtn.hidden = installMode() === null;
  };
  syncInstall();
  const offInstall = onInstallChange(syncInstall);

  root.replaceChildren(
    h('main', { class: 'list' }, h('header', { class: 'list-head' }, h('h1', {}, 'Notas'), h('div', { class: 'row' }, newBtn, installBtn, signOut)), grid),
  );

  const load = async () => {
    try {
      const notes = await listNotes();
      if (!notes.length) {
        grid.replaceChildren(h('li', { class: 'empty' }, 'Aún no hay notas.'));
        return;
      }
      grid.replaceChildren(
        ...notes.map((n) =>
          h(
            'li',
            { class: 'note-card' },
            h(
              'a',
              { href: `#/note/${n.id}` },
              h('strong', {}, n.title),
              h('span', { class: 'hint' }, `${relTime(n.updated_at)}${n.updated_by_label ? ` · ${n.updated_by_label}` : ''}`),
            ),
            iconButton('trash', `Borrar «${n.title}»`, async () => {
              const ok = await choose('¿Borrar la nota?', `«${n.title}» y sus grabaciones se borrarán en todos tus dispositivos.`, [
                { label: 'Borrar', value: true, kind: 'danger' },
                { label: 'Cancelar', value: false },
              ], false);
              if (!ok) return;
              await deleteNote(n.id).catch(() => toast('No se pudo borrar.'));
              void load();
            }),
          ),
        ),
      );
    } catch {
      grid.replaceChildren(h('li', { class: 'empty' }, 'No se pudieron cargar las notas. Revisa la conexión.'));
    }
  };
  await load();
  // Al volver a la lista desde otra app, refrescar (pudo cambiar en otro dispositivo).
  const onVis = () => document.visibilityState === 'visible' && void load();
  document.addEventListener('visibilitychange', onVis);
  dispose = () => {
    document.removeEventListener('visibilitychange', onVis);
    offInstall();
  };
}

// ───────── Router ─────────

let routing = 0;

async function route(): Promise<void> {
  const seq = ++routing;
  cleanup();
  if (!configured) return renderSetup();
  const { data } = await sb.auth.getSession();
  if (seq !== routing) return;
  if (!data.session) return renderAuth();

  const m = location.hash.match(/^#\/note\/([0-9a-f-]{36})$/i);
  if (m) {
    root.replaceChildren(h('p', { class: 'loading' }, 'Abriendo nota…'));
    try {
      const d = await openEditor(root, m[1], () => (location.hash = '#/'));
      if (seq !== routing) d();
      else dispose = d;
    } catch (err) {
      console.error(err);
      toast('No se pudo abrir la nota.');
      location.hash = '#/';
    }
    return;
  }
  await renderList();
}

window.addEventListener('hashchange', () => void route());
if (configured) {
  // Solo se re-enruta si cambia el estado de sesión: Supabase vuelve a emitir
  // SIGNED_IN al recuperar el foco y eso no debe recargar la nota abierta.
  let signedIn: boolean | null = null;
  sb.auth.onAuthStateChange((_event, session) => {
    const now = Boolean(session);
    if (signedIn !== null && now !== signedIn) void route();
    signedIn = now;
  });
}
void route();
