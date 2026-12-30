# RedLine

Review git changes on this Mac. Needs Node.js 22+ (`brew install node`) and git.

- **Start:** double-click `RedLine.command`, or run `~/Applications/RedLine/RedLine.command`. It opens http://localhost:8795.
- **Stop:** press Control-C in its Terminal window, or close the window.
- **Another port:** `REDLINE_PORT=8796 ~/Applications/RedLine/RedLine.command`

RedLine opens in a simple view: the diff, the history, your branches and pull requests. Turn on **Advanced view** in the settings menu at the top right, or press `a`, for everything else.

The server accepts connections from this computer only, and only from a browser that `RedLine.command` opened: that one gets a key, which other accounts on this Mac can't read. To use another browser, make it the default and start RedLine again. The page can run a fixed list of git commands that read, plus `git fetch`.
Pull requests need GitHub's command line tool: `brew install gh`, then `gh auth login`. RedLine only asks it for the list of open ones.
Text files open in your text editor, so that a script never runs. Images and PDFs open in their usual app, and Finder shows the rest.
Content filters that a repository sets for itself are not run, except those of Git LFS. Files stored through another filter, such as git-crypt, can then show as changed.
The page loads nothing from the internet. The network is used for three things: **Fetch**, the list of pull requests, and opening a pull request that is not on this Mac yet.

## The desktop app

RedLine is becoming a Mac app. To try it, run `npm install` and then `npm start`: it opens in a window of its own, and nothing listens on a port. The first start downloads Electron. Settings and viewed marks are kept apart from those of the browser.

`main.js` opens the window and runs the commands, `preload.js` gives the page its way to ask for them, and `commands.js` decides what is allowed.

## Tests

`npm install`, `npx playwright install chromium`, then `npm test`. On Linux without a screen, use `xvfb-run npm test`. They only touch repositories they make in a temporary folder. `npm run format` lays out the code.
