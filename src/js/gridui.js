// Grid behaviour: cell editing, keyboard, copy and paste, column menus and whole-column operations.
// The pure logic is in grid.js. Rendering is in views.js. app.js merges `gridActions` into its action table.

import { newItem, vaultOf, TYPE_LABEL, DEFAULT_VAULT } from './model.js';
import { SENSITIVE } from './records.js';
import { parseCsv } from './csv.js';
import {
  state, prefs, savePrefs, getItem, snapshot, refresh, editItem, ensureVault, ensureFolder, visibleItems, hooks, allVaults,
} from './state.js';
import {
  getCell, setCell, customId, isCustomId, customName, customNames, concealedNames, columnLabel, validateColumnName,
  renameCustom, deleteCustom, setCustomConcealed, fillColumn, moveCustomToCore, applyBlock, syncOrder,
  MOVE_TARGETS, coreColumn, CORE_COLUMNS,
} from './grid.js';
import { gridColumns, cellEl } from './views.js';
import { openModal, promptText, confirmBox, chooseBox } from './ui/modal.js';
import { copyText } from './ui/clipboard.js';
import { toast, esc, $ } from './ui/dom.js';

const g = () => state.grid;

/** Whether a new custom field in this column should be a hidden value like a password. */
function concealedFor(name) {
  if (!customNames(state.items).includes(name)) return SENSITIVE.test(name);
  return concealedNames(state.items).has(name);
}

/** Keeps vaults and folders in the sidebar in step after a cell or column changed them. */
function syncMeta(it) {
  ensureVault(vaultOf(it));
  ensureFolder(vaultOf(it), it.folder);
}

// ---------- focus ----------

function focusCell(td) {
  if (!td) return;
  for (const old of document.querySelectorAll('#rows td.cell[tabindex="0"]')) old.tabIndex = -1;
  td.tabIndex = 0;
  g().focus = { id: td.dataset.id, col: td.dataset.col };
  td.focus();
}

function neighbour(td, dr, dc) {
  if (dc) {
    let n = dc > 0 ? td.nextElementSibling : td.previousElementSibling;
    while (n && !n.classList.contains('cell')) n = dc > 0 ? n.nextElementSibling : n.previousElementSibling;
    return n;
  }
  const row = dr > 0 ? td.parentElement.nextElementSibling : td.parentElement.previousElementSibling;
  if (!row) return null;
  return [...row.children].find((c) => c.classList.contains('cell') && c.dataset.col === td.dataset.col) || null;
}

// ---------- editing one cell ----------

/** Turns a cell into an editor. `seed` replaces the text (typing over a selected cell). */
export function startEdit(td, seed) {
  if (!td || state.locked || td.classList.contains('editing')) return;
  const { id, col } = td.dataset;
  const it = getItem(id);
  if (!it) return;
  if (col === 'favorite') {
    editItem(id, (x) => { x.favorite = !x.favorite; });
    return;
  }
  const original = td.innerHTML;
  const current = getCell(it, col);
  const kind = coreColumn(col)?.kind;
  let editor;
  if (kind === 'type') {
    editor = document.createElement('select');
    editor.innerHTML = Object.values(TYPE_LABEL).map((l) => `<option${l === current ? ' selected' : ''}>${esc(l)}</option>`).join('');
  } else if (col === 'notes' || col === 'url') {
    editor = document.createElement('textarea');
    editor.rows = 3;
    editor.value = seed ?? current;
  } else {
    editor = document.createElement('input');
    editor.type = 'text';
    editor.value = seed ?? current;
  }
  editor.className = 'cell-editor';
  editor.autocomplete = 'off';
  editor.setAttribute('aria-label', columnLabel(col));
  td.classList.add('editing');
  td.replaceChildren(editor);
  editor.focus();
  if (seed === undefined && editor.select) editor.select();
  else if (editor.setSelectionRange) editor.setSelectionRange(editor.value.length, editor.value.length);

  let done = false;
  const write = (value) => {
    snapshot();
    const x = getItem(id);
    setCell(x, col, value, { concealed: isCustomId(col) && concealedFor(customName(col)) });
    x.updatedAt = new Date().toISOString();
    syncMeta(x);
  };
  const finish = (save, move, viaBlur = false) => {
    if (done) return;
    done = true;
    td.classList.remove('editing');
    const value = editor.value;
    const changed = save && value !== current;
    // Where focus goes next, worked out before the table is redrawn.
    const target = move ? neighbour(td, move.dr, move.dc) : null;
    if (!changed) {
      td.innerHTML = original;
      if (!viaBlur) focusCell(target || td);
      return;
    }
    if (viaBlur) {
      // Focus left the editor because of a click somewhere. Redrawing at once would swallow that
      // click, so save the value now, show it, and redraw a moment later.
      write(value);
      const shown = getCell(getItem(id), col);
      td.replaceChildren(Object.assign(document.createElement('span'), {
        className: 'ct',
        textContent: td.classList.contains('secret') && !g().reveal ? (shown ? '••••••••' : '') : shown.replace(/\s+/g, ' '),
      }));
      const redraw = () => {
        if (document.querySelector('#rows td.editing')) { setTimeout(redraw, 250); return; }
        const a = document.activeElement;
        if (a?.classList?.contains('cell')) { g().focus = { id: a.dataset.id, col: a.dataset.col }; g().restoreFocus = true; }
        refresh();
      };
      setTimeout(redraw, 250);
      return;
    }
    g().focus = target ? { id: target.dataset.id, col: target.dataset.col } : { id, col };
    g().restoreFocus = true;
    write(value);
    refresh();
  };
  editor.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !(e.shiftKey && editor.tagName === 'TEXTAREA')) {
      e.preventDefault();
      finish(true, { dr: e.shiftKey ? -1 : 1, dc: 0 });
    } else if (e.key === 'Tab') {
      e.preventDefault();
      finish(true, { dr: 0, dc: e.shiftKey ? -1 : 1 });
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      finish(false);
    }
  });
  editor.addEventListener('blur', () => finish(true, null, true));
  if (editor.tagName === 'SELECT') editor.addEventListener('change', () => finish(true, null, false));
}

function clearCell(td) {
  const { id, col } = td.dataset;
  const it = getItem(id);
  if (!it || !getCell(it, col)) return;
  g().restoreFocus = true;
  editItem(id, (x) => { setCell(x, col, ''); syncMeta(x); });
}

async function copyCell(td) {
  const it = getItem(td.dataset.id);
  if (!it) return;
  const value = getCell(it, td.dataset.col);
  if (!value) { toast('That cell is empty', 'warn'); return; }
  const ok = await copyText(value, { clearSeconds: prefs.clipboardClear });
  if (ok) toast(`${columnLabel(td.dataset.col)} copied${prefs.clipboardClear ? `. Clipboard clears in ${prefs.clipboardClear}s.` : '.'}`);
  else toast('Your browser blocked copying. Click the page and try again.', 'error');
}

/** Remembers which cell has focus, so redraws and keyboard moves start from it. */
export function gridFocusin(e) {
  const td = e.target?.classList?.contains('cell') ? e.target : null;
  if (!td) return;
  for (const old of document.querySelectorAll('#rows td.cell[tabindex="0"]')) if (old !== td) old.tabIndex = -1;
  td.tabIndex = 0;
  g().focus = { id: td.dataset.id, col: td.dataset.col };
}

export function gridDblclick(e) {
  const td = e.target?.closest?.('#rows td.cell');
  if (td && !e.target.closest('button')) startEdit(td);
}

/** Keyboard on a focused (not editing) cell. Returns true if the key was used. */
export function gridKeydown(e) {
  const td = e.target;
  if (!td?.classList?.contains('cell') || state.locked) return false;
  const mod = e.ctrlKey || e.metaKey;
  const move = (dr, dc) => { const n = neighbour(td, dr, dc); if (n) focusCell(n); };
  switch (e.key) {
    case 'ArrowUp': move(-1, 0); break;
    case 'ArrowDown': move(1, 0); break;
    case 'ArrowLeft': move(0, -1); break;
    case 'ArrowRight': move(0, 1); break;
    case 'Home': focusCell(td.parentElement.querySelector('td.cell')); break;
    case 'End': { const all = td.parentElement.querySelectorAll('td.cell'); focusCell(all[all.length - 1]); break; }
    case 'Enter':
    case 'F2': startEdit(td); break;
    case 'Delete':
    case 'Backspace': clearCell(td); break;
    default:
      if (mod && e.key.toLowerCase() === 'c') { copyCell(td); break; }
      if (mod || e.altKey || e.key.length !== 1) return false; // Ctrl+V and the rest are not ours
      startEdit(td, e.key); // typing replaces the cell's text, as in a spreadsheet
  }
  e.preventDefault();
  return true;
}

/** Pasting while a cell is selected fills cells from the clipboard, one per tab and line. */
export function gridPaste(e) {
  const td = document.activeElement;
  if (!td?.classList?.contains('cell') || state.locked) return false;
  const text = (e.clipboardData?.getData('text/plain') ?? '').replace(/\r\n?/g, '\n').replace(/\n$/, '');
  if (!text) return false;
  e.preventDefault();
  const rows = visibleItems();
  const cols = gridColumns();
  const row = rows.findIndex((i) => i.id === td.dataset.id);
  const col = cols.indexOf(td.dataset.col);
  if (row < 0 || col < 0) return true;
  const block = parseCsv(text, '\t');
  const v = state.view;
  const base = { vault: v.kind === 'vault' || v.kind === 'folder' ? v.vault : DEFAULT_VAULT, folder: v.kind === 'folder' ? v.folder || '' : '' };
  snapshot();
  const { changed, added, skippedColumns } = applyBlock({
    rows, cols, row, col, block,
    concealedOf: concealedFor,
    make: () => newItem(base),
  });
  const now = new Date().toISOString();
  for (const it of added) { state.items.push(it); changed.add(it); }
  for (const it of changed) { it.updatedAt = now; syncMeta(it); }
  state.started = true;
  g().focus = { id: td.dataset.id, col: td.dataset.col };
  g().restoreFocus = true;
  refresh();
  const parts = [`Pasted into ${changed.size - added.length} row(s)`];
  if (added.length) parts.push(`added ${added.length} new item(s)`);
  if (skippedColumns) parts.push(`${skippedColumns} cell(s) past the last visible column were left out`);
  toast(`${parts.join(', ')}.`, skippedColumns ? 'warn' : 'ok');
  return true;
}

// ---------- column menu ----------

let openMenuEl = null;

export function closeMenu() {
  openMenuEl?.remove();
  openMenuEl = null;
}

function showMenu(anchor, entries) {
  closeMenu();
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.setAttribute('role', 'menu');
  for (const e of entries.filter(Boolean)) {
    if (e === 'sep') {
      menu.appendChild(Object.assign(document.createElement('hr'), { className: 'menu-sep' }));
      continue;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.className = `menu-item${e.danger ? ' danger' : ''}`;
    b.textContent = e.label;
    b.disabled = !!e.disabled;
    b.addEventListener('click', () => { closeMenu(); e.run(); });
    menu.appendChild(b);
  }
  document.body.appendChild(menu);
  const r = anchor.getBoundingClientRect();
  const w = menu.offsetWidth;
  menu.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.left))}px`;
  menu.style.top = `${Math.min(window.innerHeight - menu.offsetHeight - 8, r.bottom + 4)}px`;
  openMenuEl = menu;
  menu.querySelector('button:not(:disabled)')?.focus();
  setTimeout(() => {
    const off = (ev) => {
      if (menu.contains(ev.target)) return;
      closeMenu();
      document.removeEventListener('pointerdown', off, true);
    };
    document.addEventListener('pointerdown', off, true);
  });
  menu.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') { closeMenu(); anchor.focus(); }
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const items = [...menu.querySelectorAll('button:not(:disabled)')];
      const i = items.indexOf(document.activeElement);
      items[(i + (ev.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
    }
  });
}

// ---------- whole-column operations ----------

const allColumnNames = () => [...new Set([
  ...customNames(state.items),
  ...g().order.filter(isCustomId).map(customName),
])];

function swapColumn(id, dir) {
  const vis = gridColumns();
  const j = vis.indexOf(id) + dir;
  if (j < 0 || j >= vis.length) return;
  const a = g().order.indexOf(id);
  const b = g().order.indexOf(vis[j]);
  [g().order[a], g().order[b]] = [g().order[b], g().order[a]];
  hooks.render();
}

function replaceColumnId(from, to) {
  const gr = g();
  gr.order = gr.order.map((c) => (c === from ? to : c));
  if (gr.hidden.delete(from)) gr.hidden.add(to);
  if (gr.sort?.id === from) gr.sort.id = to;
  if (gr.focus?.col === from) gr.focus.col = to;
}

function dropColumnId(id) {
  const gr = g();
  gr.order = gr.order.filter((c) => c !== id);
  gr.hidden.delete(id);
  if (gr.sort?.id === id) gr.sort = null;
  if (gr.focus?.col === id) gr.focus = null;
}

async function renameColumn(name) {
  const next = await promptText('Rename column', name, 'Column name');
  if (!next || next === name) return;
  const err = validateColumnName(next, allColumnNames(), { except: name });
  if (err) { toast(err, 'error'); return; }
  snapshot();
  const n = renameCustom(state.items, name, next);
  replaceColumnId(customId(name), customId(next));
  refresh();
  toast(`Renamed to “${next}” on ${n} item(s).`);
}

async function deleteColumn(name) {
  const count = state.items.filter((i) => (i.customFields || []).some((f) => f.name === name)).length;
  const ok = await confirmBox(
    `Delete column “${name}”?`,
    count ? `This removes the field from <strong>${count}</strong> item(s), including any in the recycle bin. You can undo it.` : 'No item has this field, so only the empty column is removed.',
    'Delete column',
  );
  if (!ok) return;
  snapshot();
  deleteCustom(state.items, name);
  dropColumnId(customId(name));
  refresh();
  toast(`Deleted column “${name}”.`);
}

async function moveColumnIntoField(name) {
  const choice = await chooseBox(
    `Move “${name}” into a built-in field`,
    'Each value moves only if that item’s field is empty, so nothing is overwritten. Websites and tags are added to. Values that can’t move stay where they are.',
    MOVE_TARGETS.map((id) => ({ value: id, label: coreColumn(id).label })),
  );
  if (!choice) return;
  snapshot();
  const { moved, kept } = moveCustomToCore(state.items, name, choice);
  if (!state.items.some((i) => (i.customFields || []).some((f) => f.name === name))) dropColumnId(customId(name));
  for (const it of state.items) syncMeta(it);
  g().hidden.delete(choice);
  refresh();
  toast(`Moved ${moved} value(s) into ${coreColumn(choice).label}${kept ? `. ${kept} stayed because that field was already filled.` : '.'}`, kept ? 'warn' : 'ok');
}

async function fillRows(id) {
  const rows = visibleItems();
  const label = columnLabel(id);
  let text;
  if (id === 'type') {
    text = await chooseBox(`Set the type of ${rows.length} row(s)`, 'Applies to the rows shown now.', Object.values(TYPE_LABEL).map((l) => ({ value: l, label: l })));
  } else if (id === 'favorite') {
    text = await chooseBox(`Favourite for ${rows.length} row(s)`, 'Applies to the rows shown now.', [{ value: 'yes', label: 'Mark as favourite' }, { value: 'no', label: 'Remove favourite' }]);
  } else {
    text = await promptText(`Set “${label}” on ${rows.length} row(s)`, '', 'Value for every row shown');
  }
  if (!text) return;
  snapshot();
  const n = fillColumn(rows, id, text, { concealed: isCustomId(id) && concealedFor(customName(id)) });
  const now = new Date().toISOString();
  for (const it of rows) { it.updatedAt = now; syncMeta(it); }
  refresh();
  toast(`Set “${label}” on ${n} row(s).`);
}

async function clearRows(id) {
  const rows = visibleItems().filter((i) => getCell(i, id));
  if (!rows.length) { toast('Nothing to clear in the rows shown.', 'warn'); return; }
  if (!(await confirmBox(`Clear “${columnLabel(id)}”?`, `This empties the value on <strong>${rows.length}</strong> row(s) shown. You can undo it.`, 'Clear'))) return;
  snapshot();
  fillColumn(rows, id, '');
  const now = new Date().toISOString();
  for (const it of rows) { it.updatedAt = now; syncMeta(it); }
  refresh();
}

function columnMenu(anchor, id) {
  const name = isCustomId(id) ? customName(id) : null;
  const rows = visibleItems().length;
  const concealed = name !== null && concealedFor(name);
  showMenu(anchor, [
    { label: 'Sort A → Z', run: () => { g().sort = { id, dir: 1 }; hooks.render(); } },
    { label: 'Sort Z → A', run: () => { g().sort = { id, dir: -1 }; hooks.render(); } },
    'sep',
    name !== null && { label: 'Rename column…', run: () => renameColumn(name) },
    { label: 'Hide column', run: () => { g().hidden.add(id); if (g().focus?.col === id) g().focus = null; hooks.render(); } },
    { label: 'Move left', run: () => swapColumn(id, -1) },
    { label: 'Move right', run: () => swapColumn(id, 1) },
    'sep',
    { label: `Set all ${rows} row(s)…`, run: () => fillRows(id), disabled: !rows },
    id !== 'type' && { label: `Clear ${rows} row(s)…`, run: () => clearRows(id), disabled: !rows },
    name !== null && 'sep',
    name !== null && {
      label: concealed ? 'Show values' : 'Hide values (like a password)',
      run: () => { snapshot(); setCustomConcealed(state.items, name, !concealed); refresh(); },
    },
    name !== null && { label: 'Move values into a built-in field…', run: () => moveColumnIntoField(name) },
    name !== null && { label: 'Delete column…', danger: true, run: () => deleteColumn(name) },
  ]);
}

// ---------- columns picker ----------

function openColumnsDialog() {
  return openModal(`
    <h2>Columns</h2>
    <p class="lede">Choose which columns show and in what order. Built-in columns can be hidden but not removed. Custom columns are the extra fields on your items.</p>
    <div id="cols-list" class="cols-list"></div>
    <div class="modal-actions">
      <button class="btn primary" data-action="modal-close">Done</button>
    </div>`, {
    onMount: (dlg) => {
      const list = dlg.querySelector('#cols-list');
      const draw = () => {
        g().order = syncOrder(g().order, state.items);
        list.innerHTML = g().order.map((id, i) => `
          <div class="cols-row" data-col="${esc(id)}">
            <label class="check"><input type="checkbox" data-cm="toggle" ${g().hidden.has(id) ? '' : 'checked'} /> <span>${esc(columnLabel(id))}${isCustomId(id) ? ' <small>custom</small>' : ''}</span></label>
            <span class="cols-move">
              <button class="btn sm ghost" data-cm="up" ${i === 0 ? 'disabled' : ''} aria-label="Move up">↑</button>
              <button class="btn sm ghost" data-cm="down" ${i === g().order.length - 1 ? 'disabled' : ''} aria-label="Move down">↓</button>
            </span>
          </div>`).join('');
      };
      list.addEventListener('click', (e) => {
        const b = e.target.closest('[data-cm]');
        if (!b) return;
        const id = b.closest('.cols-row').dataset.col;
        const order = g().order;
        const i = order.indexOf(id);
        if (b.dataset.cm === 'toggle') { if (g().hidden.has(id)) g().hidden.delete(id); else g().hidden.add(id); }
        if (b.dataset.cm === 'up' && i > 0) [order[i - 1], order[i]] = [order[i], order[i - 1]];
        if (b.dataset.cm === 'down' && i < order.length - 1) [order[i + 1], order[i]] = [order[i], order[i + 1]];
        draw();
        hooks.render();
      });
      draw();
    },
  });
}

/** Asks for a name and adds an empty custom column. Returns the name, or null. */
async function addColumn() {
  const name = await promptText('New column', '', 'Column name (for example: Security question)');
  if (!name) return null;
  const err = validateColumnName(name, allColumnNames());
  if (err) { toast(err, 'error'); return null; }
  const id = customId(name);
  g().order = [...syncOrder(g().order, state.items), id];
  g().hidden.delete(id);
  hooks.render();
  toast(`Column “${name}” added. Type in a cell to fill it. Items only get the field once it has a value.`);
  return name;
}

function addRow() {
  if (state.locked) return;
  const v = state.view;
  const extra = {};
  if (v.kind === 'type') extra.type = v.type;
  if (v.kind === 'fav') extra.favorite = true;
  const it = newItem({
    vault: v.kind === 'vault' || v.kind === 'folder' ? v.vault : (state.kdbx ? (allVaults()[0] || DEFAULT_VAULT) : DEFAULT_VAULT),
    folder: v.kind === 'folder' ? v.folder || '' : '',
    ...extra,
  });
  snapshot();
  syncMeta(it);
  state.items.push(it);
  state.started = true;
  if (['attention', 'dupes', 'totp'].includes(v.kind)) state.view = { kind: 'all' };
  if (state.query) { state.query = ''; const s = $('#search'); if (s) s.value = ''; }
  const col = gridColumns()[0];
  g().focus = { id: it.id, col };
  g().restoreFocus = true;
  refresh();
  startEdit(cellEl(it.id, col));
}

// ---------- actions ----------

export const gridActions = {
  'view-mode'(el) {
    prefs.viewMode = el.dataset.mode === 'grid' ? 'grid' : 'list';
    savePrefs();
    hooks.render();
  },
  'grid-reveal'() { g().reveal = !g().reveal; hooks.render(); },
  'row-add': addRow,
  'col-add': () => addColumn(),
  'cols-menu': openColumnsDialog,
  'col-menu': (el) => columnMenu(el, el.dataset.col),
  'col-sort'(el) {
    const id = el.dataset.col;
    const s = g().sort;
    g().sort = !s || s.id !== id ? { id, dir: 1 } : s.dir === 1 ? { id, dir: -1 } : null;
    hooks.render();
  },
};
