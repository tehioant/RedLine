// A made-up repository, shown until a real one is opened. It answers the same calls as gitRepository().
function sampleRepository() {
  const now = Math.floor(Date.now() / 1000),
    hour = 3600,
    day = 86400;
  const patches = {
    'src/booking/availability.ts': `@@ -1,18 +1,29 @@
 import { Slot, Berth } from './types';
-import { fetchTides } from '../tides/client';
+import { TideTable } from '../tides/table';
 
-export async function openSlots(berth: Berth, date: Date): Promise<Slot[]> {
-  const tides = await fetchTides(berth.harbour, date);
-  return berth.slots.filter(slot => tides.levelAt(slot.start) > berth.draft);
+const SAFETY_MARGIN_METRES = 0.4;
+
+export function openSlots(berth: Berth, date: Date, tides: TideTable): Slot[] {
+  return berth.slots
+    .filter(slot => isSameDay(slot.start, date))
+    .filter(slot => hasEnoughWater(berth, slot, tides));
+}
+
+function hasEnoughWater(berth: Berth, slot: Slot, tides: TideTable): boolean {
+  const lowest = tides.lowestBetween(slot.start, slot.end);
+  return lowest > berth.draft + SAFETY_MARGIN_METRES;
 }
 
 export function nextOpenSlot(slots: Slot[], after: Date): Slot | undefined {
-  return slots.find(slot => slot.start > after);
+  return slots
+    .filter(slot => slot.start > after)
+    .sort((a, b) => a.start.getTime() - b.start.getTime())[0];
 }
 
 export function isSameDay(a: Date, b: Date): boolean {
   return a.toDateString() === b.toDateString();
 }
`,
    'src/tides/table.ts': `@@ -0,0 +1,21 @@
+export interface TideReading {
+  time: Date;
+  metres: number;
+}
+
+export class TideTable {
+  constructor(private readonly readings: TideReading[]) {}
+
+  lowestBetween(start: Date, end: Date): number {
+    const inWindow = this.readings.filter(r => r.time >= start && r.time <= end);
+    if (inWindow.length === 0) {
+      throw new RangeError('No tide readings for this window');
+    }
+    return Math.min(...inWindow.map(r => r.metres));
+  }
+
+  covers(date: Date): boolean {
+    return this.readings.some(r => r.time.toDateString() === date.toDateString());
+  }
+}
+
`,
    'src/tides/client.ts': `@@ -1,14 +1,12 @@
 import { http } from '../http';
+import { TideTable } from './table';
 
-const cache = new Map<string, unknown>();
-
-export async function fetchTides(harbour: string, date: Date) {
-  const key = harbour + date.toISOString();
-  if (cache.has(key)) return cache.get(key);
-  const response = await http.get('/tides/' + harbour, { date });
-  cache.set(key, response.data);
-  return response.data;
+export async function fetchTides(harbour: string, date: Date): Promise<TideTable> {
+  const response = await http.get('/tides/' + harbour, { date });
+  return new TideTable(response.data.readings);
 }
 
 export const TIDE_SOURCE = 'harbour-office';
`,
    'tests/booking/availability.test.ts': `@@ -3,9 +3,24 @@ import { TideTable } from '../../src/tides/table';
 
 const berth = aBerth({ draft: 1.8 });
 
-test('returns every slot', () => {
-  expect(openSlots(berth, today)).toHaveLength(3);
+test('hides a slot when the tide drops below the draft', () => {
+  const tides = tidesAt([['09:00', 2.6], ['10:00', 1.9], ['11:00', 2.7]]);
+
+  expect(openSlots(berth, today, tides)).toHaveLength(0);
+});
+
+test('keeps a slot with water to spare', () => {
+  const tides = tidesAt([['09:00', 2.6], ['10:00', 2.5], ['11:00', 2.7]]);
+
+  expect(openSlots(berth, today, tides)).toHaveLength(1);
+});
+
+test('fails when no reading covers the slot', () => {
+  expect(() => openSlots(berth, today, tidesAt([]))).toThrow(RangeError);
 });
 
 test('finds the next open slot', () => {
   expect(nextOpenSlot(berth.slots, noon)?.start).toEqual(onePm);
 });
`,
    'src/http.ts': `@@ -8,7 +8,7 @@ export const http = axios.create({
   baseURL: config.apiUrl,
-  timeout: 30000,
+  timeout: 5000,
   headers: { Accept: 'application/json' },
 });
 
`,
    'docs/tides.md': `@@ -1,5 +1,9 @@
 # Tides
 
-Readings come from the harbour office.
+Readings come from the harbour office, one per hour.
+
+A berth is open when the lowest reading during the slot stays 0.4 m above the
+boat's draft. A slot with no reading is an error, never an open slot.
 
 See the booking guide for how slots are built.
`,
  };
  const count = (text, sign) => text.split('\n').filter(line => line[0] === sign).length;
  const file = path => ({
    path,
    old: path,
    binary: false,
    add: count(patches[path], '+'),
    del: count(patches[path], '-'),
    status: path === 'src/tides/table.ts' ? 'A' : 'M',
  });

  const people = ['Maren Holt', 'Idris Vale', 'Tomas Reyk', 'Noor Salim'];
  const define = (id, parents, who, ago, subject, paths = []) => ({
    hash: id.repeat(5),
    parents: parents.map(p => p.repeat(5)),
    author: people[who],
    time: now - ago,
    subject,
    paths,
  });
  const commits = [
    define('a91f03c7', ['c27d81b0'], 0, 2 * hour, 'docs(tides): explain the safety margin', ['docs/tides.md']),
    define('e40b7a12', ['b8e6120f', '7f3390da'], 3, 5 * hour, 'Merge branch feature/crew-list'),
    define('c27d81b0', ['5b0ce94e'], 0, 7 * hour, 'test(booking): cover low tide and missing readings', [
      'tests/booking/availability.test.ts',
    ]),
    define('7f3390da', ['19cc4e60'], 1, 22 * hour, 'feat(crew): print the crew list'),
    define('5b0ce94e', ['d1640fa8'], 0, 26 * hour, 'feat(booking): close slots the tide leaves dry', [
      'src/booking/availability.ts',
      'src/http.ts',
    ]),
    define('b8e6120f', ['3ad97c55'], 2, 30 * hour, 'fix(invoices): round to the cent'),
    define('d1640fa8', ['3ad97c55'], 0, 2 * day, 'refactor(tides): read levels from a tide table', [
      'src/tides/table.ts',
      'src/tides/client.ts',
    ]),
    define('19cc4e60', ['62e8b3f1'], 1, 3 * day, 'feat(crew): add crew members to a booking'),
    define('3ad97c55', ['62e8b3f1'], 2, 4 * day, 'build: update the toolchain'),
    define('62e8b3f1', ['08f5da9c'], 3, 6 * day, 'feat(harbours): list berths by harbour'),
    define('08f5da9c', [], 3, 9 * day, 'chore: set up the project'),
  ];
  const byHash = hash => commits.find(c => c.hash.startsWith(hash));
  const refs = [
    ['feature/tide-aware-slots', 'local', 'a91f03c7'],
    ['main', 'local', 'b8e6120f'],
    ['origin/main', 'remote', 'e40b7a12'],
    ['origin/feature/tide-aware-slots', 'remote', 'c27d81b0'],
    ['origin/feature/crew-list', 'remote', '7f3390da'],
    ['v0.1.0', 'tag', '62e8b3f1'],
  ].map(([name, kind, id]) => ({
    name,
    kind,
    hash: byHash(id).hash,
    time: byHash(id).time,
    author: byHash(id).author,
  }));

  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const folders = {
    'src/booking': 9,
    'src/tides': 5,
    'src/crew': 6,
    'src/invoices': 7,
    'src/harbours': 5,
    'web/pages': 10,
    'web/components': 14,
    'tests/booking': 5,
    'tests/invoices': 4,
    'infra/modules': 6,
    'docs/guides': 5,
  };
  const names = [
    'index',
    'service',
    'types',
    'store',
    'form',
    'list',
    'detail',
    'format',
    'rules',
    'client',
    'header',
    'table',
    'calendar',
    'panel',
  ];
  const tree = [
    ...Object.keys(patches).map(path => [(700 + random() * 3000) | 0, path]),
    ...Object.entries(folders).flatMap(([folder, n]) =>
      names
        .slice(0, n)
        .map(name => [
          (400 + random() ** 3 * 16000) | 0,
          `${folder}/${name}.${folder.startsWith('docs') ? 'md' : folder.startsWith('infra') ? 'tf' : 'ts'}`,
        ]),
    ),
  ];
  const stats = Array.from({ length: 420 }, (_, i) => {
    const start = Math.floor(random() ** 1.7 * tree.length);
    return {
      hash: String(i),
      time: now - Math.floor(random() ** 1.3 * 360 * day),
      author: people[Math.floor(random() ** 1.6 * 4)],
      files: tree
        .slice(start, start + 1 + Math.floor(random() * 4))
        .map(([, path]) => [Math.floor(random() ** 2 * 90) + 1, Math.floor(random() ** 3 * 60), path]),
    };
  });

  const ancestors = tips => {
    const seen = new Set(),
      stack = [...tips];
    while (stack.length) {
      const hash = stack.pop();
      if (!seen.has(hash)) {
        seen.add(hash);
        stack.push(...byHash(hash).parents);
      }
    }
    return seen;
  };
  const between = (known, own) => commits.filter(c => own.has(c.hash) && !known.has(c.hash));
  const resolve = async rev => {
    const hit =
      refs.find(ref => ref.name === rev)?.hash ||
      (rev === WORKTREE || rev === 'HEAD' ? commits[0].hash : byHash(rev)?.hash);
    if (!hit) throw new Error(`${rev} is not in the sample repository`);
    return hit;
  };
  return {
    sample: true,
    name: 'tidal-berths',
    root: 'sample',
    resolve,
    open: async () => ({ branch: 'feature/tide-aware-slots', remoteHead: 'origin/main', dirty: false }),
    fingerprint: async () => '',
    refs: async () => refs,
    async compare({ base, head, commit }) {
      const to = await resolve(commit || head),
        known = commit ? new Set(ancestors(byHash(to).parents)) : ancestors([await resolve(base)]);
      const own = ancestors([to]),
        list = between(known, own);
      const paths = [...new Set(list.flatMap(c => c.paths))].sort();
      return {
        from: '',
        to,
        key: to,
        commits: list,
        files: paths.map(file),
        ahead: list.length,
        behind: commits.filter(c => known.has(c.hash) && !own.has(c.hash)).length,
      };
    },
    async commits({ base, head }) {
      const known = ancestors([await resolve(base)]),
        own = ancestors([await resolve(head)]);
      return between(known, own);
    },
    patch: async f => patches[f.path],
    async log({ scope, base, head, text, author, path }) {
      const own =
        scope === 'range' ? ancestors([await resolve(base), await resolve(head)]) : new Set(commits.map(c => c.hash));
      const has = (value, part) => value.toLowerCase().includes(part.toLowerCase());
      return commits.filter(
        c =>
          own.has(c.hash) &&
          has(c.subject, text) &&
          has(c.author, author) &&
          (!path || c.paths.some(p => p.startsWith(path))),
      );
    },
    async firstParents(rev) {
      const line = [];
      for (let hash = await resolve(rev); hash; [hash] = byHash(hash).parents) line.push(hash);
      return line;
    },
    commit: async hash => ({ body: byHash(hash).subject, files: byHash(hash).paths.map(file) }),
    stats: async days => stats.filter(c => c.time > now - days * day),
    tree: async () => tree,
    lists: async () => ({
      tracking: new Map([
        [
          'feature/tide-aware-slots',
          { current: true, upstream: 'origin/feature/tide-aware-slots', gone: false, ahead: 1, behind: 0 },
        ],
        ['main', { current: false, upstream: 'origin/main', gone: false, ahead: 0, behind: 3 }],
      ]),
      worktrees: [
        { path: '~/code/tidal-berths', hash: byHash('a91f03c7').hash, branch: 'feature/tide-aware-slots' },
        { path: '~/code/tidal-berths-hotfix', hash: byHash('b8e6120f').hash, branch: 'main' },
      ],
      stashes: [
        {
          hash: byHash('5b0ce94e').hash,
          time: now - 27 * hour,
          branch: 'feature/tide-aware-slots',
          message: 'try a wider safety margin',
        },
      ],
    }),
    pulls: async () => [
      {
        number: 42,
        title: 'Close slots the tide leaves dry',
        author: 'Maren Holt',
        head: 'feature/tide-aware-slots',
        hash: byHash('c27d81b0').hash,
        base: 'main',
        review: 'APPROVED',
        time: now - 7 * hour,
        remote: 'origin',
      },
      {
        number: 40,
        title: 'Print the crew list',
        author: 'Idris Vale',
        head: 'feature/crew-list',
        hash: byHash('7f3390da').hash,
        base: 'main',
        draft: true,
        time: now - 22 * hour,
        remote: 'origin',
      },
    ],
    fetchPull: async pull => pull.hash,
    fetch: async () => '',
  };
}
