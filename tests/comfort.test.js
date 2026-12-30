const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const { lines, repository, settled, startApp, textOf } = require('./helpers.js');

let redline;
before(async () => {
  redline = await startApp();
});
after(() => redline.stop());

test('the lines below the last change can be shown in the simple view', async () => {
  const repo = repository('below');
  repo.write('long', lines(60));
  repo.write('short', lines(3));
  repo.commit('first');
  repo.git('checkout', '-qb', 'work');
  repo.write('long', lines(60).replace('line 1\n', 'edited\n'));
  repo.write('short', lines(3).replace('line 1\n', 'edited\n'));
  repo.commit('edit');
  const page = await redline.open(repo.root, { head: 'work' }),
    more = page.locator('.file[data-path=long] [data-act=more]');
  await page.waitForFunction(() => entries.get('long').hunks && entries.get('short').hunks);
  assert.equal(await page.locator('.file[data-path=short] [data-act=more]').count(), 0);
  await more.click();
  await page.waitForFunction(() => entries.get('long').hunks[0].lines.length === 27);
  await more.click();
  await page.waitForFunction(() => entries.get('long').hunks[0].lines.length === 61);
  assert.equal(await more.count(), 0);
  assert.match(await textOf(page, 'long'), /line 60/);
});

test('a repository without commits is explained, and the open one stays', async () => {
  const repo = repository('full'),
    empty = repository('empty');
  repo.write('a', '1\n');
  repo.commit('first');
  const page = await redline.open(repo.root);
  await page.evaluate(root => openFolder(root), empty.root);
  await page.waitForSelector('#toast:not([hidden])');
  assert.match(await page.locator('#toast').innerText(), /empty has no commits yet/);
  assert.equal(await page.evaluate(() => app.repo.name), 'full');
});

test('a repository inside another one is explained', async () => {
  const repo = repository('outer');
  repo.commit('first');
  const inner = repository('outer/inner');
  inner.write('a', '1\n');
  inner.commit('first');
  const page = await redline.open(repo.root);
  await page.waitForFunction(() => entries.get('inner')?.hunks);
  assert.match(await textOf(page, 'inner'), /git repository of its own/);
  assert.match(await page.locator('.file[data-path=inner] header').innerText(), /^inner\s+another repository/);
});

test('[ and ] work on keyboards that need Option for them', async () => {
  const repo = repository('keys');
  repo.commit('first');
  repo.git('checkout', '-qb', 'work');
  repo.commit('second');
  repo.commit('third');
  const page = await redline.open(repo.root, { head: 'work' });
  const press = async options => {
    await page.evaluate(
      options =>
        dispatchEvent.call(
          document.body,
          new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...options }),
        ),
      options,
    );
    await settled(page);
    return page.locator('#flow h1').innerText();
  };
  assert.equal(await press({ key: ']', altKey: true, shiftKey: true }), 'third');
  assert.equal(await press({ key: ']' }), 'second');
  assert.equal(await press({ key: '[', altKey: true, ctrlKey: true }), 'third');
  assert.equal(await press({ key: 'a', altKey: true }), 'third');
  assert.equal(await page.evaluate(() => state.advanced), false);
});

test('every view has one main heading, and no view reports an error', async () => {
  const repo = repository('headings');
  repo.write('a', '1\n');
  repo.commit('first');
  const page = await redline.open(repo.root, { head: 'main', advanced: true });
  for (const view of ['changes', 'graph', 'hotspots', 'activity']) {
    await page.evaluate(view => go(view), view);
    assert.equal(await page.evaluate(view => $(view).querySelectorAll('h1').length, view), 1, view);
  }
  assert.deepEqual(page.errors, []);
});
