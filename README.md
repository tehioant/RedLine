# RedLine

Review git changes on this Mac. Needs Python 3.9+ and git.

- **Start:** double-click `RedLine.command`, or run `~/Applications/RedLine/RedLine.command`. It opens http://localhost:8795.
- **Stop:** press Control-C in its Terminal window, or close the window.
- **Another port:** `REDLINE_PORT=8796 ~/Applications/RedLine/RedLine.command`

RedLine opens in a simple view: the diff, the history, your branches and pull requests. Turn on **Advanced view** in the settings menu at the top right, or press `a`, for everything else.

The server accepts connections from this computer only. The page can run a fixed list of git commands that read, plus `git fetch`.
Pull requests need GitHub's command line tool: `brew install gh`, then `gh auth login`. RedLine only asks it for the list of open ones.
Files that would run when opened, such as scripts, are shown in Finder instead.
The page loads nothing from the internet. The network is used for three things: **Fetch**, the list of pull requests, and opening a pull request that is not on this Mac yet.

## Tests

`npm install`, `npx playwright install chromium`, then `npm test`. They need Node 22+, Python 3.9+ and git, and only touch repositories they make in a temporary folder.
