# RedLine

Review git changes on this Mac.

## Install

You need git and Node.js 22.12+ (`brew install node`). In this folder:

```sh
npm install
npm run build
```

This puts RedLine in the `Applications` folder of your home folder. Open it from there, and keep it in the Dock if you like. Node.js is only used to build it. To update, get the new code and run both commands again.

## Use

RedLine opens in a simple view: the diff, the history, your branches and pull requests. Turn on **Advanced view** in the settings menu at the top right, or press `a`, for everything else.

Pull requests need GitHub's command line tool: `brew install gh`, then `gh auth login`. RedLine only asks it for the list of open ones.
Text files open in your text editor, so that a script never runs. Images and PDFs open in their usual app, and Finder shows the rest.
Content filters that a repository sets for itself are not run, except those of Git LFS. Files stored through another filter, such as git-crypt, can then show as changed.

## What it can do on your Mac

Nothing listens on the network, and the page loads nothing from the internet. The page can run a fixed list of git commands that read, plus `git fetch`. The network is used for three things: **Fetch**, the list of pull requests, and opening a pull request that is not on this Mac yet.

`main.js` opens the window and runs the commands, `preload.js` gives the page its way to ask for them, and `commands.js` decides what is allowed. The page is in `app`.

## Tests

`npm install`, then `npm test`. Windows open and close while they run. On Linux without a screen, use `xvfb-run npm test`. They only touch repositories they make in a temporary folder. `npm run format` lays out the code.

To run RedLine without building it: `npm start`.
