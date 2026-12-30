// The git commands that both the page and commands.js need to know.
// What every git command starts with.
const GIT_OPTIONS = [
  '--no-pager',
  '--no-optional-locks',
  '--literal-pathspecs',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.quotePath=false',
  '-c',
  'log.showSignature=false',
  '-c',
  'color.ui=false',
  '-c',
  'diff.suppressBlankEmpty=false',
];
// Updates every remote. FETCH_TARGETS asks where the remotes write to.
const FETCH = ['fetch', '--all', '--prune', '--no-prune-tags', '--no-recurse-submodules'];
const FETCH_TARGETS = ['config', '--get-regexp', '^remote\\..*\\.fetch$'];
if (typeof module !== 'undefined') module.exports = { GIT_OPTIONS, FETCH, FETCH_TARGETS };
