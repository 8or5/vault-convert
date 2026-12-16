// Turns loose "records" (CSV rows, JSON objects) into items. Used by every importer that does not
// have a fixed layout. Each source column is matched to a field by name, and the match can be
// overridden per column, which is what the import dialog's "Columns" table does.

import { newItem, toIso, hostOf, splitUrls, DEFAULT_VAULT } from './model.js';

// Normalised header names (lower case, letters and digits only) for each logical field.
// Earlier names win when two columns fill the same field.
export const FIELD_ALIASES = {
  name: ['name', 'title', 'itemname', 'entryname', 'itemtitle', 'label', 'entry', 'accountname', 'displayname', 'site', 'sitename', 'service', 'servicename'],
  url: ['url', 'uri', 'uris', 'urls', 'website', 'websites', 'webaddress', 'web', 'link', 'links', 'loginuri', 'loginuris', 'origin', 'formactionorigin', 'location', 'domain', 'hostname', 'host'],
  username: ['username', 'loginusername', 'user', 'loginname', 'login', 'email', 'userid', 'useremail', 'usernameemail', 'accountusername', 'emailaddress', 'identifier'],
  password: ['password', 'loginpassword', 'pass', 'pwd', 'passwd', 'passwordvalue', 'secret', 'passphrase'],
  totp: ['totp', 'otp', 'otpauth', 'loginotp', 'logintotp', 'onetimepassword', 'totpsecret', 'totpuri', 'twofactor', 'authenticator', 'mfa', 'twofa', '2fa'],
  notes: ['notes', 'note', 'notesplain', 'extra', 'comments', 'comment', 'memo', 'description', 'loginnotes', 'secretnotes', 'remarks'],
  folder: ['folder', 'foldername', 'folders', 'folderpath', 'grouping', 'group', 'groupname', 'groups'],
  vault: ['vault', 'vaultname', 'collection', 'collections', 'space', 'library'],
  favorite: ['favorite', 'favourite', 'favorites', 'favourites', 'fav', 'starred', 'isfavorite'],
  type: ['type', 'itemtype', 'kind', 'category', 'templatetype', 'typename'],
  created: ['created', 'createdat', 'createtime', 'timecreated', 'dateadded', 'datecreated', 'creationtime', 'creationdate'],
  updated: ['updated', 'updatedat', 'lastmodified', 'modifiedat', 'timemodified', 'timelastmodified', 'revisiondate', 'lastmodifieddate', 'updatetime', 'lastmodificationtime', 'modified'],
  tags: ['tags', 'tag', 'labels'],
};

/** What a source column can be sent to. Order is the order of the import dialog's menu. */
export const TARGETS = [
  { id: 'name', label: 'Name' },
  { id: 'url', label: 'Website' },
  { id: 'username', label: 'Username' },
  { id: 'password', label: 'Password' },
  { id: 'totp', label: 'One-time code' },
  { id: 'notes', label: 'Notes' },
  { id: 'folder', label: 'Folder' },
  { id: 'vault', label: 'Vault' },
  { id: 'tags', label: 'Tags' },
  { id: 'favorite', label: 'Favourite' },
  { id: 'type', label: 'Item type' },
  { id: 'created', label: 'Created date' },
  { id: 'updated', label: 'Updated date' },
  { id: 'custom', label: 'Custom field' },
  { id: 'skip', label: 'Skip (do not import)' },
];

export const SENSITIVE = /pin|secret|cvv|cvc|code|number|passport|security|password/i;
export const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
export const humanize = (k) => k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_.]+/g, ' ').replace(/^./, (c) => c.toUpperCase());

const ALIAS_ENTRIES = Object.entries(FIELD_ALIASES);
const MULTI = new Set(['url', 'tags']); // several columns may contribute to these

/**
 * Which field a column name suggests, or null. An exact name beats the last part of a dotted
 * name (so "login.password" and "credentials.password" both mean password), and a lower
 * `rank` wins when two columns compete for the same field.
 */
export function inferTarget(key) {
  const full = norm(key);
  for (const [target, aliases] of ALIAS_ENTRIES) {
    const i = aliases.indexOf(full);
    if (i >= 0) return { target, rank: i };
  }
  const last = norm(String(key).split('.').pop());
  if (last && last !== full) {
    for (const [target, aliases] of ALIAS_ENTRIES) {
      const i = aliases.indexOf(last);
      if (i >= 0) return { target, rank: 100 + i };
    }
  }
  return null;
}

/** Flattens nested JSON to dotted keys. Lists of plain values are joined by newlines. */
export function flattenRecord(obj, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v === null || v === undefined) continue;
    if (Array.isArray(v)) {
      if (v.every((x) => x === null || typeof x !== 'object')) out[key] = v.filter((x) => x !== null && x !== '').join('\n');
      else v.forEach((x, i) => { if (x && typeof x === 'object') flattenRecord(x, `${key}${i}`, out); });
    } else if (typeof v === 'object') {
      flattenRecord(v, key, out);
    } else {
      out[key] = String(v);
    }
  }
  return out;
}

function typeFrom(raw) {
  const v = String(raw || '').toLowerCase();
  if (/card|credit|debit|payment/.test(v)) return 'card';
  if (/identity|passport|driver|licen[cs]e/.test(v)) return 'identity';
  if (/note|memo/.test(v)) return 'note';
  return 'login';
}

/**
 * Builds one item from one record. `overrides` maps a column name to a field id from TARGETS and
 * beats name matching. When two columns fill the same single-valued field, the first filled one
 * wins and any different value from the others is kept as a custom field, never dropped.
 */
export function recordToItem(rec, overrides = {}) {
  const groups = {};
  const custom = [];
  Object.keys(rec).forEach((key, order) => {
    const value = String(rec[key] ?? '');
    let target;
    let rank = 0;
    if (overrides[key]) {
      target = overrides[key];
      rank = -1;
    } else {
      const hit = inferTarget(key);
      if (hit) ({ target, rank } = hit);
      else target = 'custom';
    }
    if (target === 'skip') return;
    if (target === 'custom') {
      if (value.trim()) custom.push({ key, value, order });
      return;
    }
    (groups[target] ||= []).push({ key, value, rank, order });
  });

  const filled = (target) => (groups[target] || [])
    .filter((e) => e.value.trim() !== '')
    .sort((a, b) => a.rank - b.rank || a.order - b.order);
  const pick = (target) => {
    const [first, ...rest] = filled(target);
    if (!first) return '';
    for (const e of rest) if (e.value.trim() !== first.value.trim()) custom.push({ key: e.key, value: e.value, order: e.order });
    return first.value;
  };
  const pickAll = (target) => filled(target).map((e) => e.value);

  const name = pick('name');
  const urls = [...new Set(splitUrls(pickAll('url').join('\n')))];
  const username = pick('username').trim();
  const password = pick('password');
  const totp = pick('totp').trim();
  const notes = pick('notes');
  const folder = pick('folder').trim();
  const vault = pick('vault').trim();
  const fav = pick('favorite');
  const typeRaw = pick('type');
  const created = pick('created');
  const updated = pick('updated');
  const tags = pickAll('tags').join(',');

  let type = typeFrom(typeRaw);
  // Rows with nothing login-like (no user, password, site or one-time code) are treated as notes.
  if (!typeRaw && !username && !password && !urls.length && !totp) type = 'note';

  const item = newItem({
    type,
    urls,
    username,
    password,
    totp,
    notes,
    folder,
    vault: vault || DEFAULT_VAULT,
    favorite: /^(1|true|yes|y|x|on)$/i.test(fav.trim()),
    tags: [...new Set(tags.split(/[,;]/).map((t) => t.trim()).filter(Boolean))],
    customFields: custom
      .sort((a, b) => a.order - b.order)
      .map((c) => ({ name: c.key, value: c.value, hidden: SENSITIVE.test(c.key) })),
    createdAt: toIso(created),
    updatedAt: toIso(updated),
  });
  item.name = name.trim() || hostOf(urls[0]) || username || 'Untitled';
  return item;
}

const hasContent = (rec) => Object.values(rec).some((v) => String(v ?? '').trim());

export function recordsToItems(records, overrides = {}) {
  return records.filter(hasContent).map((rec) => recordToItem(rec, overrides));
}

/** One line per source column, for the import dialog: where it goes, an example, how many rows fill it. */
export function describeColumns(records, overrides = {}) {
  const columns = new Map();
  for (const rec of records) {
    for (const [key, raw] of Object.entries(rec)) {
      const value = String(raw ?? '');
      let c = columns.get(key);
      if (!c) {
        const hit = inferTarget(key);
        c = { key, inferred: hit ? hit.target : 'custom', sample: '', filled: 0 };
        columns.set(key, c);
      }
      if (value.trim()) {
        c.filled++;
        if (!c.sample) c.sample = value;
      }
    }
  }
  return [...columns.values()].map((c) => {
    const target = overrides[c.key] || c.inferred;
    const secret = target === 'password' || target === 'totp' || SENSITIVE.test(c.key);
    const flat = c.sample.replace(/\s+/g, ' ');
    return {
      ...c,
      target,
      sample: secret && flat ? '••••••' : flat.length > 40 ? `${flat.slice(0, 40)}…` : flat,
    };
  });
}

/** Standard result for any importer that works from records. Keeps the records so the dialog can re-map them. */
export function parseRecords(records, format, warnings) {
  const skipped = records.filter((r) => !hasContent(r)).length;
  if (skipped) warnings.push(`${skipped} empty row(s) skipped.`);
  return { format, items: recordsToItems(records), warnings, records };
}

// ---------- finding records inside arbitrary JSON ----------

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const recognised = (rec) => Object.keys(rec).some((k) => {
  const hit = inferTarget(k);
  return hit && hit.target !== 'type' && hit.target !== 'folder' && hit.target !== 'vault';
});

const CREDENTIAL = new Set(['username', 'password', 'totp', 'url']);
function looksLikeRecord(obj) {
  const found = new Set();
  for (const [k, v] of Object.entries(obj)) {
    if (v !== null && typeof v === 'object') continue;
    const hit = inferTarget(k);
    if (hit && hit.rank < 100 && CREDENTIAL.has(hit.target)) found.add(hit.target);
  }
  return found.size >= 2;
}

/** Arrays of objects anywhere inside `node` (not inside the records themselves). */
function recordArrays(node, path = '', depth = 0, out = []) {
  if (Array.isArray(node)) {
    const objects = node.filter(isPlain);
    if (objects.length) out.push({ path, rows: objects });
    else if (node.length > 1 && node.every((r) => Array.isArray(r))) out.push({ path, table: node });
    return out;
  }
  if (isPlain(node) && depth < 5) {
    for (const [k, v] of Object.entries(node)) {
      if (v && typeof v === 'object') recordArrays(v, path ? `${path}/${k}` : k, depth + 1, out);
    }
  }
  return out;
}

function tableToRecords(table) {
  const [head, ...rows] = table;
  const seen = new Map();
  const headers = head.map((h) => {
    const base = String(h ?? '').trim() || 'column';
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    return n > 1 ? `${base} ${n}` : base;
  });
  return rows.map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i] === null || r[i] === undefined ? '' : String(r[i])])));
}

/**
 * Finds the list of records in any JSON document. Handles a plain list, a list inside one or more
 * wrapper objects ({"data": {"entries": [...]}}), several lists (one per category), an object whose
 * values are records keyed by name or id, a single record, and a list of rows with a header row.
 * Returns { records, shape } where records are flat objects ready for recordsToItems.
 */
export function findRecords(data) {
  if (Array.isArray(data) && data.length && data.every((r) => Array.isArray(r)) && data[0].every((h) => typeof h === 'string')) {
    return { records: tableToRecords(data), shape: 'table' };
  }
  // An object with its own credential fields (two or more of username, password, code, site) is one record.
  if (isPlain(data) && looksLikeRecord(data)) return { records: [flattenRecord(data)], shape: 'single' };

  let sets = recordArrays(data);
  if (sets.length > 1) {
    const good = sets.filter((s) => (s.rows || []).some((r) => recognised(flattenRecord(r))));
    if (good.length) sets = good;
  }
  if (sets.length === 1) {
    const s = sets[0];
    return s.table
      ? { records: tableToRecords(s.table), shape: 'table' }
      : { records: s.rows.map((o) => flattenRecord(o)), shape: 'list' };
  }
  if (sets.length > 1) {
    const records = [];
    for (const s of sets) {
      if (s.table) continue;
      for (const o of s.rows) records.push(flattenRecord({ section: s.path, ...o }));
    }
    return { records, shape: 'sections' };
  }
  // An object whose values are records, keyed by name or id.
  if (isPlain(data)) {
    const entries = Object.entries(data).filter(([, v]) => isPlain(v));
    if (entries.length && entries.length === Object.keys(data).length) {
      const records = entries.map(([key, v]) => {
        const flat = flattenRecord(v);
        return Object.keys(flat).some((k) => inferTarget(k)?.target === 'name') ? flat : { name: key, ...flat };
      });
      return { records, shape: 'keyed' };
    }
    if (Object.keys(data).length) return { records: [flattenRecord(data)], shape: 'single' };
  }
  return { records: [], shape: 'none' };
}

/** JSON Lines: one object per line. Returns the objects, or null if the text is not JSON Lines. */
export function parseJsonLines(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const out = [];
  for (const line of lines) {
    try {
      out.push(JSON.parse(line));
    } catch {
      return null;
    }
  }
  return out;
}
