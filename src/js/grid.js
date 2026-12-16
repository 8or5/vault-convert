// Spreadsheet-style editing. Pure functions over items, so they can be tested without a browser.
//
// A "column" is either one of the built-in fields (CORE_COLUMNS) or a custom field name, which
// is shared by every item that has a custom field of that name. Whole-column operations (rename,
// delete, fill, move into a built-in field) change every item at once.

import { TYPES, TYPE_LABEL, newItem, splitUrls, DEFAULT_VAULT } from './model.js';

export const CORE_COLUMNS = [
  { id: 'name', label: 'Name' },
  { id: 'type', label: 'Type', kind: 'type' },
  { id: 'username', label: 'Username' },
  { id: 'password', label: 'Password', secret: true },
  { id: 'url', label: 'Website' },
  { id: 'totp', label: 'One-time code', secret: true },
  { id: 'notes', label: 'Notes', multiline: true },
  { id: 'vault', label: 'Vault' },
  { id: 'folder', label: 'Folder' },
  { id: 'tags', label: 'Tags' },
  { id: 'favorite', label: 'Favourite', kind: 'bool' },
];

/** Hidden until the person turns them on. */
export const DEFAULT_HIDDEN = ['type', 'favorite'];

/** Built-in fields a custom column can be moved into. */
export const MOVE_TARGETS = ['name', 'username', 'password', 'url', 'totp', 'notes', 'folder', 'vault', 'tags'];

export const customId = (name) => `f:${name}`;
export const isCustomId = (id) => id.startsWith('f:');
export const customName = (id) => id.slice(2);
export const coreColumn = (id) => CORE_COLUMNS.find((c) => c.id === id);

export const columnLabel = (id) => (isCustomId(id) ? customName(id) || '(unnamed)' : coreColumn(id)?.label || id);
export const isSecretColumn = (id, hiddenNames = new Set()) =>
  isCustomId(id) ? hiddenNames.has(customName(id)) : !!coreColumn(id)?.secret;

/** Custom field names used by the items, in order of first appearance. */
export function customNames(items) {
  const seen = new Set();
  for (const it of items) for (const f of it.customFields || []) seen.add(f.name);
  return [...seen];
}

/** Names of custom columns whose values are concealed in at least one item. */
export function concealedNames(items) {
  const out = new Set();
  for (const it of items) for (const f of it.customFields || []) if (f.hidden) out.add(f.name);
  return out;
}

/**
 * Keeps a column order up to date: unknown columns are added at the end, and built-in columns
 * are always present. Custom columns that no item has any more stay, because the person may have
 * just added them and not typed a value yet.
 */
export function syncOrder(order, items) {
  const known = new Set(order);
  const next = [...order];
  for (const c of CORE_COLUMNS) if (!known.has(c.id)) next.push(c.id);
  for (const name of customNames(items)) if (!known.has(customId(name))) next.push(customId(name));
  return next;
}

// ---------- reading and writing one cell ----------

const parseBool = (t) => /^(1|true|yes|y|x|on|★)$/i.test(String(t).trim());

export function parseType(text) {
  const t = String(text).trim().toLowerCase();
  if (!t) return null;
  const hit = TYPES.find((id) => id === t || TYPE_LABEL[id].toLowerCase() === t);
  if (hit) return hit;
  if (/card|credit|debit/.test(t)) return 'card';
  if (/ident/.test(t)) return 'identity';
  if (/note/.test(t)) return 'note';
  if (/login|password|account/.test(t)) return 'login';
  return null;
}

/** The cell's value as editable text. */
export function getCell(item, id) {
  if (isCustomId(id)) return (item.customFields || []).find((f) => f.name === customName(id))?.value ?? '';
  switch (id) {
    case 'name': return item.name || '';
    case 'type': return TYPE_LABEL[item.type] || item.type;
    case 'username': return item.username || '';
    case 'password': return item.password || '';
    case 'url': return (item.urls || []).join('\n');
    case 'totp': return item.totp || '';
    case 'notes': return item.notes || '';
    case 'vault': return item.vault || DEFAULT_VAULT;
    case 'folder': return item.folder || '';
    case 'tags': return (item.tags || []).join(', ');
    case 'favorite': return item.favorite ? 'Yes' : '';
    default: return '';
  }
}

/**
 * Writes text into a cell. Returns true if the item changed. Empty text clears the field; for a
 * custom column that removes the field from this item. `concealed` says whether new custom
 * fields in this column should be hidden values.
 */
export function setCell(item, id, text, { concealed = false } = {}) {
  const value = String(text ?? '');
  const before = getCell(item, id);
  if (isCustomId(id)) {
    const name = customName(id);
    const fields = (item.customFields ||= []);
    const i = fields.findIndex((f) => f.name === name);
    if (!value) {
      if (i < 0) return false;
      fields.splice(i, 1);
      return true;
    }
    if (i >= 0) {
      if (fields[i].value === value) return false;
      fields[i].value = value;
    } else {
      fields.push({ name, value, hidden: concealed });
    }
    return true;
  }
  switch (id) {
    case 'name': item.name = value.trim(); break;
    case 'type': {
      const t = parseType(value);
      if (!t) return false;
      item.type = t;
      break;
    }
    case 'username': item.username = value.trim(); break;
    case 'password': item.password = value; break;
    case 'url': item.urls = splitUrls(value); break;
    case 'totp': item.totp = value.trim(); break;
    case 'notes': item.notes = value; break;
    case 'vault': item.vault = value.trim() || DEFAULT_VAULT; break;
    case 'folder': item.folder = value.trim(); break;
    case 'tags': item.tags = [...new Set(value.split(/[,;\n]/).map((t) => t.trim()).filter(Boolean))]; break;
    case 'favorite': item.favorite = parseBool(value); break;
    default: return false;
  }
  return getCell(item, id) !== before;
}

/** A value to sort by. */
export function sortValue(item, id) {
  if (id === 'favorite') return item.favorite ? '1' : '0';
  return getCell(item, id).toLowerCase();
}

// ---------- column names ----------

/** Returns a message if the name cannot be used for a custom column, or '' if it is fine. */
export function validateColumnName(name, existingNames, { except } = {}) {
  const n = String(name ?? '').trim();
  if (!n) return 'Give the column a name.';
  const low = n.toLowerCase();
  if (CORE_COLUMNS.some((c) => c.label.toLowerCase() === low || c.id === low)) return `“${n}” is a built-in column.`;
  if (existingNames.some((e) => e !== except && e.toLowerCase() === low)) return `A column named “${n}” already exists.`;
  return '';
}

// ---------- whole-column operations ----------

/** Renames a custom field on every item. Returns how many items changed. */
export function renameCustom(items, from, to) {
  let n = 0;
  for (const it of items) {
    let hit = false;
    for (const f of it.customFields || []) if (f.name === from) { f.name = to; hit = true; }
    if (hit) n++;
  }
  return n;
}

/** Removes a custom field from every item. */
export function deleteCustom(items, name) {
  let n = 0;
  for (const it of items) {
    const before = (it.customFields || []).length;
    it.customFields = (it.customFields || []).filter((f) => f.name !== name);
    if (it.customFields.length !== before) n++;
  }
  return n;
}

/** Marks every field of this name as concealed or visible. */
export function setCustomConcealed(items, name, hidden) {
  let n = 0;
  for (const it of items) for (const f of it.customFields || []) if (f.name === name && !!f.hidden !== hidden) { f.hidden = hidden; n++; }
  return n;
}

/** Writes the same text into one column of every given item. Returns how many changed. */
export function fillColumn(items, id, text, opts) {
  let n = 0;
  for (const it of items) if (setCell(it, id, text, opts)) n++;
  return n;
}

/**
 * Moves a custom column's values into a built-in field and removes the custom field.
 * A value only moves if the built-in field is empty (Website and Tags add to what is there);
 * otherwise the custom field is left alone so nothing is overwritten.
 * Returns { moved, kept }.
 */
export function moveCustomToCore(items, name, target) {
  let moved = 0;
  let kept = 0;
  for (const it of items) {
    const i = (it.customFields || []).findIndex((f) => f.name === name);
    if (i < 0) continue;
    const value = it.customFields[i].value;
    if (!String(value).trim()) {
      it.customFields.splice(i, 1);
      continue;
    }
    const current = getCell(it, target);
    const additive = target === 'url' || target === 'tags';
    if (current && !additive) {
      kept++;
      continue;
    }
    setCell(it, target, additive && current ? `${current}\n${value}` : value);
    it.customFields.splice(i, 1);
    moved++;
  }
  return { moved, kept };
}

// ---------- pasting a block of cells ----------

/**
 * Pastes a table of text (rows of cells) starting at (row, col). `rows` are the items shown in
 * the grid, `cols` the visible column ids. Cells past the last column are dropped. Rows past the
 * last item become new items. Returns { changed: Set of items, added: [new items], skippedColumns }.
 */
export function applyBlock({ rows, cols, row, col, block, concealedOf = () => false, make = () => newItem() }) {
  const changed = new Set();
  const added = [];
  let skippedColumns = 0;
  block.forEach((cells, r) => {
    let item = rows[row + r];
    if (!item) {
      if (cells.every((t) => !String(t ?? '').trim())) return; // do not create empty items from blank rows
      item = make();
      added.push(item);
      rows = [...rows, item]; // later rows of this paste land in the new items too
    }
    cells.forEach((text, c) => {
      const id = cols[col + c];
      if (!id) { skippedColumns++; return; }
      if (setCell(item, id, text, { concealed: isCustomId(id) && concealedOf(customName(id)) })) changed.add(item);
    });
  });
  return { changed, added, skippedColumns };
}
