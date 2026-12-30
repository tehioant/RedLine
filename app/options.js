// What every git command starts with. server.py reads this list too, so it has to stay valid JSON.
const GIT_OPTIONS = [
  "--no-pager",
  "--no-optional-locks",
  "--literal-pathspecs",
  "-c", "core.fsmonitor=false",
  "-c", "core.quotePath=false",
  "-c", "log.showSignature=false",
  "-c", "color.ui=false",
  "-c", "diff.suppressBlankEmpty=false"
];
