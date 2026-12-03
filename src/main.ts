import './style.css';
import { configured, sb } from './supabase';
import { createGroup, createNote, deleteGroup, deleteNote, listGroups, listNotesWithGroups, setNoteProps, updateGroup } from './notes';
import type { NoteGroup, NoteListItem, NoteMode } from './types';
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

// ───────── Lista de notas y grupos ─────────

/** Colores para notas y grupos (null = sin color). */
const PALETTE: (string | null)[] = [null, '#e03131', '#f08c00', '#f2c94c', '#2f9e44', '#12b886', '#1971c2', '#7048e8', '#d6336c'];
const COLOR_NAMES: Record<string, string> = {
  '#e03131': 'rojo', '#f08c00': 'naranja', '#f2c94c': 'amarillo', '#2f9e44': 'verde',
  '#12b886': 'turquesa', '#1971c2': 'azul', '#7048e8': 'morado', '#d6336c': 'rosa',
};

/** Última vista de la lista (todas o un grupo), para volver a ella desde una nota. */
let lastListHash = '#/';

function colorPicker(current: string | null, onPick: (c: string | null) => void): HTMLElement {
  const wrap = h('div', { class: 'color-pick', role: 'radiogroup', 'aria-label': 'Color' });
  const paint = (sel: string | null) => {
    for (const b of wrap.children) (b as HTMLElement).setAttribute('aria-checked', String((b as HTMLElement).dataset.c === String(sel)));
  };
  for (const c of PALETTE) {
    const b = h('button', {
      class: `swatch${c ? '' : ' none'}`,
      type: 'button',
      role: 'radio',
      'aria-label': c ? `Color ${COLOR_NAMES[c]}` : 'Sin color',
      onclick: () => {
        paint(c);
        onPick(c);
      },
    });
    b.dataset.c = String(c);
    if (c) b.style.setProperty('--c', c);
    wrap.append(b);
  }
  paint(current);
  return wrap;
}

/** Diálogo con contenido libre; `close(v)` lo cierra devolviendo v. */
function dialog<T>(title: string, build: (close: (v: T) => void) => (Node | string)[], dismiss: T): Promise<T> {
  return new Promise((resolve) => {
    const dlg = h('dialog', { class: 'dlg' });
    const close = (v: T) => {
      dlg.close();
      dlg.remove();
      resolve(v);
    };
    dlg.append(h('h2', {}, title), ...build(close));
    dlg.addEventListener('cancel', (e) => {
      e.preventDefault();
      close(dismiss);
    });
    document.body.append(dlg);
    dlg.showModal();
  });
}

/** Crear o editar un grupo: nombre y color. Devuelve null si se cancela. */
function groupDialog(title: string, g?: NoteGroup): Promise<{ name: string; color: string | null } | null> {
  let color = g?.color ?? PALETTE[6];
  return dialog<{ name: string; color: string | null } | null>(title, (close) => {
    const name = h('input', { class: 'field', value: g?.name ?? '', placeholder: 'Nombre del grupo', maxlength: 60, 'aria-label': 'Nombre del grupo', enterkeyhint: 'done' });
    const ok = h('button', { class: 'btn primary', type: 'button', onclick: () => close({ name: name.value.trim() || 'Grupo', color }) }, 'Guardar');
    name.addEventListener('keydown', (e) => e.key === 'Enter' && ok.click());
    setTimeout(() => name.focus(), 50);
    return [
      name,
      h('p', { class: 'dlg-label' }, 'Color'),
      colorPicker(color, (c) => (color = c)),
      h('div', { class: 'dlg-actions' }, ok, h('button', { class: 'btn plain', type: 'button', onclick: () => close(null) }, 'Cancelar')),
    ];
  }, null);
}

async function renderList(groupId: string | null): Promise<void> {
  lastListHash = location.hash || '#/';
  const body = h('div', { class: 'list-body' }, h('p', { class: 'loading' }, 'Cargando…'));
  const titleEl = h('h1', {}, 'Notas');
  const back = h('a', { class: 'btn plain back-link', href: '#/', hidden: !groupId, html: `${icon('back')}<span>Todas</span>` });
  const groupMenu = iconButton('more', 'Editar grupo', () => void editGroup(), 'group-menu');
  groupMenu.hidden = true;

  let groups: NoteGroup[] = [];
  let canGroup = false;

  const newBtn = h('button', {
    class: 'btn primary',
    type: 'button',
    html: `${icon('plus')}<span>Nueva nota</span>`,
    onclick: async () => {
      const mode = await choose<NoteMode | null>(
        'Nueva nota',
        'Cuaderno: una hoja con renglones a la vez; cada grabación queda marcada en su página. Lienzo: espacio libre sin límites.',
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
        const n = await createNote(mode, canGroup ? groupId : null);
        location.hash = `#/note/${n.id}`;
      } catch {
        toast('No se pudo crear la nota.');
        newBtn.disabled = false;
      }
    },
  });
  const newGroupBtn = h('button', {
    class: 'btn',
    type: 'button',
    hidden: true,
    html: `${icon('folder')}<span>Nuevo grupo</span>`,
    onclick: async () => {
      const r = await groupDialog('Nuevo grupo');
      if (!r) return;
      try {
        await createGroup(r.name, r.color);
        void load();
      } catch {
        toast('No se pudo crear el grupo.');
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
    h(
      'main',
      { class: 'list' },
      h('header', { class: 'list-head' }, h('div', { class: 'list-title' }, back, titleEl, groupMenu), h('div', { class: 'row' }, newBtn, newGroupBtn, installBtn, signOut)),
      body,
    ),
  );

  async function editGroup(): Promise<void> {
    const g = groups.find((x) => x.id === groupId);
    if (!g) return;
    const pick = await choose<'edit' | 'delete' | null>(g.name, 'Las notas del grupo no se borran: quedan en «Sin grupo».', [
      { label: 'Cambiar nombre y color', value: 'edit', kind: 'primary' },
      { label: 'Borrar grupo', value: 'delete', kind: 'danger' },
      { label: 'Cancelar', value: null },
    ], null);
    try {
      if (pick === 'edit') {
        const r = await groupDialog('Editar grupo', g);
        if (r) await updateGroup(g.id, r);
        void load();
      } else if (pick === 'delete') {
        await deleteGroup(g.id);
        location.hash = '#/';
      }
    } catch {
      toast('No se pudo guardar el grupo.');
    }
  }

  async function noteMenu(n: NoteListItem): Promise<void> {
    let color = n.color ?? null;
    let group = n.group_id ?? '';
    const r = await dialog<'save' | 'delete' | null>(n.title, (close) => {
      const items: (Node | string)[] = [];
      if (canGroup) {
        const sel = h('select', { class: 'field', 'aria-label': 'Grupo' });
        sel.append(h('option', { value: '' }, 'Sin grupo'), ...groups.map((g) => h('option', { value: g.id }, g.name)));
        sel.value = group;
        sel.addEventListener('change', () => (group = sel.value));
        items.push(h('p', { class: 'dlg-label' }, 'Color'), colorPicker(color, (c) => (color = c)), h('p', { class: 'dlg-label' }, 'Grupo'), sel);
      } else {
        items.push(h('p', {}, 'Para usar grupos y colores, ejecuta supabase/migrations/003_groups_colors.sql en Supabase.'));
      }
      items.push(
        h(
          'div',
          { class: 'dlg-actions' },
          canGroup ? h('button', { class: 'btn primary', type: 'button', onclick: () => close('save') }, 'Guardar') : '',
          h('button', { class: 'btn danger', type: 'button', onclick: () => close('delete') }, 'Borrar nota'),
          h('button', { class: 'btn plain', type: 'button', onclick: () => close(null) }, 'Cancelar'),
        ),
      );
      return items;
    }, null);
    try {
      if (r === 'save') {
        await setNoteProps(n.id, { color, group_id: group || null });
        void load();
      } else if (r === 'delete') {
        const ok = await choose('¿Borrar la nota?', `«${n.title}» y sus grabaciones se borrarán en todos tus dispositivos.`, [
          { label: 'Borrar', value: true, kind: 'danger' },
          { label: 'Cancelar', value: false },
        ], false);
        if (!ok) return;
        await deleteNote(n.id);
        void load();
      }
    } catch {
      toast('No se pudo guardar. Revisa la conexión.');
    }
  }

  const noteCard = (n: NoteListItem) => {
    const li = h(
      'li',
      { class: 'note-card' },
      h(
        'a',
        { href: `#/note/${n.id}` },
        h('strong', {}, n.title),
        h('span', { class: 'hint' }, `${relTime(n.updated_at)}${n.updated_by_label ? ` · ${n.updated_by_label}` : ''}`),
      ),
      iconButton('more', `Opciones de «${n.title}»`, () => void noteMenu(n)),
    );
    if (n.color) {
      li.classList.add('colored');
      li.style.setProperty('--c', n.color);
    }
    return li;
  };

  const groupCard = (g: NoteGroup, count: number) => {
    const a = h(
      'a',
      { class: 'group-card', href: `#/g/${g.id}` },
      h('span', { class: 'folder', html: icon('folder') }),
      h('strong', {}, g.name),
      h('span', { class: 'hint' }, count === 1 ? '1 nota' : `${count} notas`),
    );
    if (g.color) a.style.setProperty('--c', g.color);
    return h('li', {}, a);
  };

  const load = async () => {
    try {
      const res = await listNotesWithGroups();
      canGroup = res.groups;
      groups = canGroup ? await listGroups().catch(() => ((canGroup = false), [])) : [];
      newGroupBtn.hidden = !canGroup || !!groupId;
      const current = groups.find((g) => g.id === groupId) ?? null;
      if (groupId && !current) {
        location.hash = '#/';
        return;
      }
      titleEl.textContent = current ? current.name : 'Notas';
      titleEl.style.color = current?.color ?? '';
      groupMenu.hidden = !current;

      const known = new Set(groups.map((g) => g.id));
      const ungrouped = res.notes.filter((n) => !n.group_id || !known.has(n.group_id));
      const shown = current ? res.notes.filter((n) => n.group_id === current.id) : ungrouped;
      const parts: HTMLElement[] = [];
      if (!canGroup) {
        parts.push(h('p', { class: 'hint warn' }, 'Grupos y colores: ejecuta supabase/migrations/003_groups_colors.sql en Supabase para activarlos.'));
      }
      if (!current && groups.length) {
        parts.push(
          h('h2', { class: 'section' }, 'Grupos'),
          h('ul', { class: 'group-grid' }, ...groups.map((g) => groupCard(g, res.notes.filter((n) => n.group_id === g.id).length))),
          h('h2', { class: 'section' }, 'Sin grupo'),
        );
      }
      parts.push(
        shown.length
          ? h('ul', { class: 'note-grid' }, ...shown.map(noteCard))
          : h('p', { class: 'empty' }, current ? 'Este grupo está vacío. Crea una nota aquí o mueve notas desde ⋯.' : groups.length ? 'Todas tus notas están en grupos.' : 'Aún no hay notas.'),
      );
      body.replaceChildren(...parts);
    } catch {
      body.replaceChildren(h('p', { class: 'empty' }, 'No se pudieron cargar las notas. Revisa la conexión.'));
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
      const d = await openEditor(root, m[1], () => (location.hash = lastListHash));
      if (seq !== routing) d();
      else dispose = d;
    } catch (err) {
      console.error(err);
      toast('No se pudo abrir la nota.');
      location.hash = '#/';
    }
    return;
  }
  const g = location.hash.match(/^#\/g\/([0-9a-f-]{36})$/i);
  await renderList(g ? g[1] : null);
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
