const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const { repository, startApp } = require('./helpers.js');

let redline;
before(async () => {
  redline = await startApp();
});
after(() => redline.stop());

test('marking files stays quick when a change has 1,500 files', async () => {
  const repo = repository('large');
  repo.commit('first');
  repo.git('checkout', '-qb', 'work');
  for (let i = 0; i < 1500; i++) repo.write(`folder${i % 30}/file${i}.ts`, `${i}\n`);
  repo.commit('many');
  const page = await redline.open(repo.root, { head: 'work', advanced: true });
  const [one, clear, ticks] = await page.evaluate(() => {
    const time = act => {
      const start = performance.now();
      act();
      document.body.offsetHeight;
      return performance.now() - start;
    };
    const path = [...entries.keys()][3],
      one = time(() => setSeen(path, true, false));
    setSeenAll([...entries.values()], true);
    return [
      one,
      time(() => $('opt-unsee').click()),
      document.querySelectorAll('#list-files .seen, #spine .seen, #branch .seen').length,
    ];
  });
  console.log(`one mark: ${Math.round(one)} ms, clearing 1,500: ${Math.round(clear)} ms`);
  assert.equal(ticks, 0);
  assert.ok(one < 500 && clear < 4000, `${one} ms and ${clear} ms`); // far above what it takes, for slow computers
  assert.equal(await page.locator('#progress-text').innerText(), '0 of 1,500 files viewed');
});

test('a mark shows in the list, the bars and the strip', async () => {
  const repo = repository('places');
  repo.commit('first');
  repo.git('checkout', '-qb', 'work');
  repo.write('a', '1\n');
  repo.write('b', '1\n');
  repo.commit('two');
  const page = await redline.open(repo.root, { head: 'work', advanced: true });
  const places = () =>
    page.evaluate(() => [...document.querySelectorAll('.seen')].map(el => el.dataset.path ?? el.dataset.leaf));
  await page.evaluate(() => setSeen('b', true, false));
  assert.deepEqual(await places(), ['b', 'b', 'b']);
  assert.equal(await page.locator('#list-files [data-path=b] .tick svg').count(), 1);
  await page.evaluate(() => setSeen('b', false, false));
  assert.deepEqual(await places(), []);
});

test('a browser without the key is told how to get it', async () => {
  const page = await redline.browser.newPage();
  await page.goto(redline.address);
  await page.waitForSelector('#toast:not([hidden])');
  assert.match(await page.locator('#toast').innerText(), /Start RedLine.command again/);
  await page.goto(`${redline.address}/#key=${redline.key}`);
  await page.waitForSelector('#note-go:not([hidden])');
  assert.doesNotMatch(page.url(), /key/);
});
