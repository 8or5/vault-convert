import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFile, remapParsed } from '../src/js/importers.js';

const load = (value, name = 'data.json') =>
  parseFile(name, new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)));

test('a plain list of objects with unfamiliar key names', async () => {
  const r = await load([
    { site: 'GitHub', login: 'ann', pwd: 'pw1', link: 'https://github.com', pin: '1234' },
    { site: 'Mail', login: 'bob', pwd: 'pw2' },
  ]);
  assert.equal(r.count, 2);
  const [a] = r.items;
  assert.deepEqual([a.name, a.username, a.password, a.urls[0]], ['GitHub', 'ann', 'pw1', 'https://github.com']);
  assert.deepEqual(a.customFields.map((f) => [f.name, f.value, f.hidden]), [['pin', '1234', true]]);
});

test('a list inside wrapper objects is found', async () => {
  const r = await load({ meta: { version: 3 }, data: { entries: [{ title: 'A', username: 'u', password: 'p' }] } });
  assert.equal(r.count, 1);
  assert.equal(r.items[0].name, 'A');
});

test('nested objects: the last part of a dotted name decides the field', async () => {
  const r = await load([{ title: 'Bank', credentials: { user: 'ann', password: 'pw' }, sites: [{ uri: 'https://bank.example' }] }]);
  const it = r.items[0];
  assert.equal(it.username, 'ann');
  assert.equal(it.password, 'pw');
  assert.deepEqual(it.urls, ['https://bank.example']);
});

test('an object keyed by name becomes one item per key, using the key as the name', async () => {
  const r = await load({ 'github.com': { username: 'ann', password: 'a' }, 'mail.test': { username: 'bob', password: 'b', name: 'Mail' } });
  assert.deepEqual(r.items.map((i) => i.name).sort(), ['Mail', 'github.com']);
});

test('JSON Lines (one object per line)', async () => {
  const r = await load('{"name":"A","password":"1"}\n{"name":"B","password":"2"}\n', 'data.jsonl');
  assert.equal(r.count, 2);
  assert.equal(r.items[1].password, '2');
});

test('rows with a header row (list of lists)', async () => {
  const r = await load([['Name', 'User', 'Password'], ['A', 'u1', 'p1'], ['B', 'u2', 'p2']]);
  assert.equal(r.count, 2);
  assert.equal(r.items[0].username, 'u1');
});

test('several lists become one set of items with a section field', async () => {
  const r = await load({ logins: [{ name: 'A', password: 'x' }], wifi: [{ name: 'Home', password: 'y' }] });
  assert.equal(r.count, 2);
  assert.match(r.format, /several lists/);
  assert.ok(r.items.every((i) => i.customFields.some((f) => f.name === 'section')));
});

test('a single record', async () => {
  const r = await load({ name: 'Solo', username: 'u', password: 'p' });
  assert.equal(r.count, 1);
  assert.equal(r.items[0].name, 'Solo');
});

test('two columns for the same field: nothing is dropped when they differ', async () => {
  const r = await load([{ username: 'ann', email: 'ann@example.com', password: 'p' }]);
  const it = r.items[0];
  assert.equal(it.username, 'ann');
  assert.deepEqual(it.customFields.map((f) => [f.name, f.value]), [['email', 'ann@example.com']]);
  const same = await load([{ username: 'ann', email: 'ann', password: 'p' }]);
  assert.equal(same.items[0].customFields.length, 0);
});

test('column choices re-map the same file', async () => {
  const parsed = await load([{ who: 'ann', secretword: 'pw', where: 'https://x.test', misc: 'keep' }]);
  assert.equal(parsed.items[0].username, '');
  const col = Object.fromEntries(parsed.columns.map((c) => [c.key, c]));
  assert.equal(col.where.target, 'custom');
  assert.equal(col.secretword.sample, '••••••', 'password-like samples are masked in the dialog');
  const next = remapParsed(parsed, { who: 'username', secretword: 'password', where: 'url', misc: 'skip' });
  const it = next.items[0];
  assert.deepEqual([it.username, it.password, it.urls[0], it.customFields.length], ['ann', 'pw', 'https://x.test', 0]);
  assert.equal(next.columns.find((c) => c.key === 'who').target, 'username');
});

test('invalid or empty JSON gives a clear message', async () => {
  await assert.rejects(() => load('{ nope'), /Invalid JSON/);
  await assert.rejects(() => load({}), /No records/);
  await assert.rejects(() => load('[1, 2, 3]'), /No records/);
});

test('Bitwarden JSON still imports as Bitwarden, not as generic records', async () => {
  const r = await load({ encrypted: false, folders: [], items: [{ type: 1, name: 'X', login: { username: 'u', password: 'p', uris: [{ uri: 'https://x.test' }] } }] });
  assert.equal(r.format, 'Bitwarden JSON');
  assert.equal(r.columns, null);
});

test('a list under an "accounts" key is not mistaken for a 1Password export', async () => {
  const text = JSON.stringify({ accounts: [{ site: 'GitHub', who: 'ann', secretword: 'x' }, { site: 'Mail', who: 'bob', secretword: 'y' }] });
  const r = await parseFile('a.json', new TextEncoder().encode(text));
  assert.equal(r.items.length, 2);
  assert.match(r.format, /JSON/);
  assert.equal(r.items[0].name, 'GitHub');
});
