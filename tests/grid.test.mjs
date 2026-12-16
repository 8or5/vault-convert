import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newItem } from '../src/js/model.js';
import {
  getCell, setCell, customNames, syncOrder, validateColumnName, renameCustom, deleteCustom, setCustomConcealed,
  fillColumn, moveCustomToCore, applyBlock, sortValue, columnLabel, customId, CORE_COLUMNS,
} from '../src/js/grid.js';

const make = () => [
  newItem({ name: 'A', username: 'a', customFields: [{ name: 'PIN', value: '1', hidden: true }, { name: 'Shop', value: 's1', hidden: false }] }),
  newItem({ name: 'B', customFields: [{ name: 'PIN', value: '2', hidden: true }] }),
  newItem({ name: 'C' }),
];

test('cells read and write each built-in field', () => {
  const it = newItem({ name: 'A' });
  assert.equal(setCell(it, 'username', '  ann '), true);
  assert.equal(it.username, 'ann');
  setCell(it, 'url', 'https://a.test; https://b.test');
  assert.deepEqual(it.urls, ['https://a.test', 'https://b.test']);
  assert.equal(getCell(it, 'url'), 'https://a.test\nhttps://b.test');
  setCell(it, 'tags', 'x, y,, x');
  assert.deepEqual(it.tags, ['x', 'y']);
  setCell(it, 'favorite', 'yes');
  assert.equal(it.favorite, true);
  setCell(it, 'type', 'Secure note');
  assert.equal(it.type, 'note');
  assert.equal(setCell(it, 'type', 'nonsense'), false, 'an unknown type is ignored');
  assert.equal(it.type, 'note');
  setCell(it, 'vault', '');
  assert.equal(it.vault, 'Personal');
  assert.equal(setCell(it, 'username', 'ann'), false, 'writing the same value is not a change');
});

test('custom cells create, update and remove the field', () => {
  const it = newItem({ name: 'A' });
  assert.equal(setCell(it, customId('Pin'), '12', { concealed: true }), true);
  assert.deepEqual(it.customFields, [{ name: 'Pin', value: '12', hidden: true }]);
  setCell(it, customId('Pin'), '34');
  assert.equal(it.customFields[0].value, '34');
  assert.equal(setCell(it, customId('Pin'), ''), true);
  assert.equal(it.customFields.length, 0);
  assert.equal(setCell(it, customId('Pin'), ''), false);
});

test('column list and order', () => {
  const items = make();
  assert.deepEqual(customNames(items), ['PIN', 'Shop']);
  const order = syncOrder([], items);
  assert.equal(order.length, CORE_COLUMNS.length + 2);
  assert.deepEqual(syncOrder(order, items), order, 'syncing again changes nothing');
  assert.ok(syncOrder([...order, customId('Added')], items).includes(customId('Added')), 'an added empty column stays');
  assert.equal(columnLabel(customId('PIN')), 'PIN');
});

test('column names are validated', () => {
  const names = ['PIN', 'Shop'];
  assert.match(validateColumnName('', names), /name/);
  assert.match(validateColumnName('password', names), /built-in/);
  assert.match(validateColumnName('Website', names), /built-in/);
  assert.match(validateColumnName('pin', names), /already exists/);
  assert.equal(validateColumnName('pin', names, { except: 'PIN' }), '', 'renaming to its own name in another case is allowed');
  assert.equal(validateColumnName('Security question', names), '');
});

test('rename, delete and conceal affect every item', () => {
  const items = make();
  assert.equal(renameCustom(items, 'PIN', 'Code'), 2);
  assert.deepEqual(customNames(items), ['Code', 'Shop']);
  assert.equal(setCustomConcealed(items, 'Code', false), 2);
  assert.ok(items[0].customFields.every((f) => !f.hidden));
  assert.equal(deleteCustom(items, 'Shop'), 1);
  assert.deepEqual(customNames(items), ['Code']);
});

test('fill a column', () => {
  const items = make();
  assert.equal(fillColumn(items, 'folder', 'Work'), 3);
  assert.ok(items.every((i) => i.folder === 'Work'));
  assert.equal(fillColumn(items, customId('Shop'), 'x', { concealed: false }), 3);
  assert.equal(getCell(items[2], customId('Shop')), 'x');
});

test('moving a custom column into a built-in field never overwrites', () => {
  const items = make();
  items[0].username = 'keep';
  const r = moveCustomToCore(items, 'PIN', 'username');
  assert.deepEqual(r, { moved: 1, kept: 1 });
  assert.equal(items[0].username, 'keep');
  assert.equal(items[0].customFields.some((f) => f.name === 'PIN'), true, 'the value that could not move stays');
  assert.equal(items[1].username, '2');
  assert.equal(items[1].customFields.length, 0);

  const urls = [newItem({ urls: ['https://a.test'], customFields: [{ name: 'Alt', value: 'https://b.test', hidden: false }] })];
  moveCustomToCore(urls, 'Alt', 'url');
  assert.deepEqual(urls[0].urls, ['https://a.test', 'https://b.test'], 'websites are added to, not replaced');
});

test('pasting a block fills cells, adds items for extra rows, and skips blank rows', () => {
  const items = [newItem({ name: 'A' }), newItem({ name: 'B' })];
  const cols = ['name', 'username', customId('PIN')];
  const res = applyBlock({
    rows: items, cols, row: 1, col: 0,
    block: [['B2', 'u2', 'p2'], ['C', 'u3', '3'], ['', '', ''], ['D', 'u4', '4', 'overflow']],
  });
  assert.equal(items[1].name, 'B2');
  assert.equal(res.added.length, 2, 'the blank row did not create an item');
  assert.deepEqual(res.added.map((i) => i.name), ['C', 'D']);
  assert.equal(res.skippedColumns, 1);
  assert.equal(getCell(res.added[0], customId('PIN')), '3');
});

test('sorting values are case-insensitive', () => {
  assert.equal(sortValue(newItem({ name: 'Abc' }), 'name'), 'abc');
  assert.equal(sortValue(newItem({ favorite: true }), 'favorite'), '1');
});
