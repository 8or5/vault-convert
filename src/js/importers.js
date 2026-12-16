// Import: detects a file's format from its bytes and turns its records into items.
// Unknown layouts fall back to header-name matching, and unmatched columns are kept as
// custom fields so nothing is silently dropped.

import { parseCsv, detectDelimiter } from './csv.js';
import { readZip } from './zip.js';
import { newItem, toIso, hostOf, uid, DEFAULT_VAULT } from './model.js';
import {
  norm, humanize, SENSITIVE, flattenRecord, parseRecords, findRecords, parseJsonLines, recordsToItems, describeColumns,
} from './records.js';
import { isKdbx, openKdbx } from './kdbx.js';
import { decryptBitwardenExport, BitwardenCryptoError } from './bwcrypto.js';
import { addAttachmentBytes } from './attachments.js';

/** Thrown when a file is encrypted and no password was supplied. The UI asks for one and retries. */
export class NeedsPassword extends Error {
  constructor(kind) {
    super(kind === 'kdbx' ? 'This KeePass database is encrypted.' : 'This Bitwarden export is password protected.');
    this.name = 'NeedsPassword';
    this.kind = kind; // 'kdbx' | 'bitwarden'
  }
}

const BW_TYPE = { 1: 'login', 2: 'note', 3: 'card', 4: 'identity' };
const CAT_1PUX = { '001': 'login', '005': 'login', '002': 'card', '003': 'note', '004': 'identity' };

/**
 * Entry point. `bytes` is a Uint8Array of the file contents.
 * `options` carries { password, keyFile } for encrypted files. Without them, an encrypted
 * file throws NeedsPassword so the caller can ask the user and call again.
 */
export async function parseFile(fileName, bytes, options = {}) {
  let result;
  if (isKdbx(bytes)) {
    if (options.password === undefined && !options.keyFile) throw new NeedsPassword('kdbx');
    const { items } = await openKdbx(bytes, options);
    // Imported items must not be tied to the source file: fresh ids, and attachments count as new.
    const live = items.filter((i) => !i.trashed).map((i) => ({
      ...i,
      id: uid(),
      attachments: i.attachments.map((a) => ({ ...a, existing: false })),
      pwHistory: undefined,
      historyCount: undefined,
    }));
    const warnings = live.length < items.length ? [`${items.length - live.length} item(s) in the recycle bin were not imported.`] : [];
    result = { format: 'KeePass KDBX', items: live, warnings };
  } else if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const entries = await readZip(bytes);
    if (!entries.has('export.data')) throw new Error('ZIP archive without a recognised export inside.');
    result = parse1pux(JSON.parse(decodeText(entries.get('export.data'))), []);
  } else {
    const text = decodeText(bytes).replace(/^﻿/, '');
    const head = text.trimStart();
    if (head.startsWith('<')) result = parseKeePassXml(text, []);
    else if (head.startsWith('{') || head.startsWith('[')) result = await parseJson(text, [], options);
    else if (head.startsWith('***')) result = parse1pif(text, []);
    else result = parseCsvText(text, []);
  }
  const items = result.items.map((it) => ({ ...it, source: result.format }));
  return {
    ...result,
    items,
    fileName,
    count: items.length,
    // Files read from named columns can be re-mapped in the import dialog.
    columns: result.records ? describeColumns(result.records) : null,
  };
}

function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  return new TextDecoder('utf-8').decode(bytes);
}

// ---------- JSON ----------

/** Our own export: items map straight back, so nothing is lost on a round trip. */
function parseVaultConvertJson(data, warnings) {
  const items = (data.items || []).map((raw) => {
    const item = newItem({ ...raw, id: undefined });
    item.attachments = (raw.attachments || [])
      .filter((a) => a && a.name)
      .map((a) => {
        const bytes = a.data ? Uint8Array.from(atob(a.data), (c) => c.charCodeAt(0)) : new Uint8Array();
        return { id: addAttachmentBytes(bytes), name: a.name, size: bytes.length };
      });
    return item;
  });
  return { format: 'Vault Convert JSON', items, warnings };
}

async function parseJson(text, warnings, options = {}) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    const lines = parseJsonLines(text); // JSON Lines: one object per line
    if (!lines) throw new Error(`Invalid JSON: ${e.message}`);
    data = lines;
  }
  if (Array.isArray(data)) {
    if (data.some((i) => i && Array.isArray(i.fields))) return parseEnpassJson({ items: data }, warnings);
    return recordsFromJson(data, 'Generic JSON', warnings);
  }
  if (!data || typeof data !== 'object') throw new Error('Unrecognised JSON structure.');
  if (data.format === 'vault-convert' && Array.isArray(data.items)) return parseVaultConvertJson(data, warnings);
  if (data.encrypted === true) {
    const accountOnly = !data.passwordProtected && !data.salt;
    if (!accountOnly && options.password === undefined) throw new NeedsPassword('bitwarden');
    const inner = await decryptBitwardenExport(data, options.password); // throws a clear error for account-only files
    const result = await parseJson(inner, warnings, {});
    return { ...result, format: 'Bitwarden JSON (encrypted)' };
  }
  // 1Password's export has accounts[].vaults[]; any other file that merely has an "accounts" key is a generic list.
  if (Array.isArray(data.accounts) && data.accounts.some((a) => a && Array.isArray(a.vaults))) return parse1pux(data, warnings);
  if (Array.isArray(data.items)) {
    if ('encrypted' in data || data.items.some((i) => typeof i.type === 'number')) return parseBitwardenJson(data, warnings);
    if (data.items.some((i) => Array.isArray(i.fields))) return parseEnpassJson(data, warnings);
    return recordsFromJson(data.items, 'JSON export', warnings);
  }
  // Anything else: look for the list of records wherever it is (wrapper objects, one list per
  // category, an object keyed by name, or a single record).
  return recordsFromJson(data, 'Generic JSON', warnings);
}

function recordsFromJson(data, format, warnings) {
  const { records, shape } = findRecords(data);
  if (!records.length) throw new Error('No records found in this JSON. It should contain a list of objects, one per item.');
  if (shape === 'sections') format = 'Generic JSON (several lists)';
  return parseRecords(records, format, warnings);
}

function parseBitwardenJson(data, warnings) {
  const folders = new Map((data.folders || []).map((f) => [f.id, f.name || '']));
  const items = (data.items || []).map((b) => {
    const login = b.login || {};
    const item = newItem({
      type: BW_TYPE[b.type] || 'login',
      name: b.name || '',
      notes: b.notes || '',
      folder: folders.get(b.folderId) || '',
      favorite: !!b.favorite,
      urls: (login.uris || []).map((u) => u.uri).filter(Boolean),
      username: login.username || '',
      password: login.password || '',
      totp: login.totp || '',
      customFields: (b.fields || []).map((f) => ({ name: f.name || '', value: f.value || '', hidden: f.type === 1 })),
      createdAt: toIso(b.creationDate),
      updatedAt: toIso(b.revisionDate),
    });
    if (b.card) item.customFields.push(...objectToFields(b.card));
    if (b.identity) item.customFields.push(...objectToFields(b.identity));
    if (!item.name) item.name = hostOf(item.urls[0]) || item.username || 'Untitled';
    return item;
  });
  return { format: 'Bitwarden JSON', items, warnings };
}

function objectToFields(obj) {
  return Object.entries(obj || {})
    .filter(([, v]) => v !== null && v !== undefined && String(v) !== '')
    .map(([k, v]) => ({ name: humanize(k), value: String(v), hidden: SENSITIVE.test(k) }));
}

function parseEnpassJson(data, warnings) {
  const records = data.items.map((it) => {
    const rec = {
      title: it.title || it.subtitle || '',
      category: it.category || '',
      note: it.note || it.notes || '',
      folder: Array.isArray(it.folders) ? it.folders.join(' / ') : it.folder || '',
    };
    for (const f of it.fields || []) {
      if (f.value === undefined || f.value === null || f.value === '') continue;
      const t = String(f.type || '').toLowerCase();
      const key = { username: 'username', email: 'username', password: 'password', website: 'url', url: 'url', totp: 'totp', otp: 'totp' }[t] || f.label || t || 'field';
      if (key === 'url') rec.url = rec.url ? `${rec.url}\n${f.value}` : String(f.value);
      else if (rec[key] === undefined) rec[key] = String(f.value);
      else rec[`${key} ${Object.keys(rec).length}`] = String(f.value);
    }
    return rec;
  });
  return parseRecords(records, 'Enpass JSON', warnings);
}

function parse1pux(data, warnings) {
  const items = [];
  for (const account of data.accounts || []) {
    for (const vault of account.vaults || []) {
      const vaultName = vault.attrs?.name || DEFAULT_VAULT;
      for (const it of vault.items || []) {
        const o = it.overview || {};
        const d = it.details || {};
        const item = newItem({
          type: CAT_1PUX[it.categoryUuid] || 'login',
          name: o.title || '',
          vault: vaultName,
          favorite: Number(it.favIndex) > 0,
          urls: uniqueList([o.url, ...(o.urls || []).map((u) => u.url)]),
          notes: d.notesPlain || '',
          tags: o.tags || [],
          createdAt: toIso(it.createdAt),
          updatedAt: toIso(it.updatedAt),
          password: d.password || '',
        });
        for (const f of d.loginFields || []) {
          if (f.designation === 'username') item.username = f.value || '';
          else if (f.designation === 'password') item.password = f.value || '';
        }
        for (const s of d.sections || []) {
          for (const f of s.fields || []) {
            const [kind, value] = Object.entries(f.value || {})[0] || [];
            if (value === undefined || value === null || value === '') continue;
            if (kind === 'totp') item.totp = String(value);
            else {
              const label = [s.title, f.title].filter(Boolean).join(' · ') || 'Field';
              item.customFields.push({ name: label, value: typeof value === 'object' ? JSON.stringify(value) : String(value), hidden: kind === 'concealed' });
            }
          }
        }
        if (!item.name) item.name = hostOf(item.urls[0]) || item.username || 'Untitled';
        items.push(item);
      }
    }
  }
  return { format: '1Password (1PUX)', items, warnings };
}

function uniqueList(list) {
  return [...new Set(list.filter(Boolean))];
}

// ---------- 1PIF (older 1Password format: JSON records separated by ***uuid*** lines) ----------

function parse1pif(text, warnings) {
  const chunks = text.split(/^\*\*\*[0-9a-f-]+\*\*\*\s*$/im).map((s) => s.trim()).filter(Boolean);
  const records = [];
  let bad = 0;
  for (const chunk of chunks) {
    let r;
    try {
      r = JSON.parse(chunk);
    } catch {
      bad++;
      continue;
    }
    const sc = r.secureContents || {};
    const rec = {
      title: r.title || '',
      type: r.typeName || '',
      url: [r.location, ...(sc.URLs || []).map((u) => u.url)].filter(Boolean).join('\n'),
      notes: sc.notesPlain || '',
      favorite: r.faveIndex ? '1' : '',
    };
    for (const f of sc.fields || []) {
      if (f.value === undefined || f.value === '') continue;
      if (f.designation === 'username') rec.username = String(f.value);
      else if (f.designation === 'password') rec.password = String(f.value);
      else rec[f.title || f.name || 'field'] = String(f.value);
    }
    records.push(rec);
  }
  if (bad) warnings.push(`${bad} record(s) could not be read.`);
  return parseRecords(records, '1Password (1PIF)', warnings);
}

// ---------- KeePass 2 XML ----------

function parseKeePassXml(text, warnings) {
  if (typeof DOMParser === 'undefined') throw new Error('XML import needs a browser.');
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('Invalid KeePass XML.');
  const rootGroup = doc.querySelector('KeePassFile > Root > Group');
  if (!rootGroup) throw new Error('KeePass XML without a Root group.');
  const records = [];
  const childOf = (el, tag) => [...el.children].find((c) => c.tagName === tag) || { children: [] };
  const childText = (el, tag) => [...el.children].find((c) => c.tagName === tag)?.textContent ?? '';
  const walk = (group, path) => {
    for (const child of [...group.children]) {
      if (child.tagName === 'Group') {
        walk(child, [...path, childText(child, 'Name')]);
      } else if (child.tagName === 'Entry') {
        const rec = {
          vault: path[0] || '',
          folder: path.slice(1).join(' / '),
          created: childText(childOf(child, 'Times'), 'CreationTime'),
          lastmodificationtime: childText(childOf(child, 'Times'), 'LastModificationTime'),
        };
        for (const s of child.children) {
          if (s.tagName !== 'String') continue;
          const key = childText(s, 'Key');
          const value = childText(s, 'Value');
          if (key) rec[key] = value;
        }
        records.push(rec);
      }
    }
  };
  walk(rootGroup, []);
  return parseRecords(records, 'KeePass XML', warnings);
}

// ---------- CSV ----------

const CSV_SIGNATURES = [
  ['Bitwarden CSV', (h) => h.includes('loginuri') || h.includes('loginpassword')],
  ['LastPass CSV', (h) => h.includes('grouping') && h.includes('extra')],
  ['KeePassXC CSV', (h) => h[0] === 'group' && h.includes('totp')],
  ['Proton Pass CSV', (h) => h.includes('email') && h.includes('vault') && h.includes('type')],
  ['Apple Passwords CSV', (h) => h.includes('otpauth') && h.includes('title')],
  ['Firefox CSV', (h) => h.includes('httprealm') || h.includes('formactionorigin')],
  ['Dashlane CSV', (h) => h.includes('username2') || h.includes('username3')],
  ['1Password CSV', (h) => h.includes('title') && h.includes('website') && h.includes('vault')],
  ['Chrome / Google / Edge CSV', (h) => h.length <= 6 && h.includes('name') && h.includes('url') && h.includes('password')],
];

function parseCsvText(text, warnings) {
  const rows = parseCsv(text, detectDelimiter(text));
  if (rows.length < 2) throw new Error('No data rows found. Is this a CSV export?');
  const seen = new Map();
  const headers = rows[0].map((h) => {
    const base = h.trim() || 'column';
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    return n > 1 ? `${base} ${n}` : base;
  });
  const normHeaders = headers.map(norm);
  const format = (CSV_SIGNATURES.find(([, test]) => test(normHeaders)) || [null])[0] || 'Generic CSV';
  const records = rows.slice(1).map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? ''])));
  return parseRecords(records, format, warnings);
}

/**
 * Re-reads a parsed file with the user's column choices (column name -> field id from TARGETS).
 * Returns a new parsed result, or the same one if the file has no columns to map.
 */
export function remapParsed(parsed, overrides) {
  if (!parsed.records) return parsed;
  const items = recordsToItems(parsed.records, overrides).map((it) => ({ ...it, source: parsed.format }));
  return { ...parsed, items, count: items.length, columns: describeColumns(parsed.records, overrides) };
}
