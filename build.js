// Builds RedLine.app for this Mac and puts it in the Applications folder of this account.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { packager } = require('@electron/packager');

const NEEDED = /^(\/(app(\/.*)?|main\.js|preload\.js|commands\.js|package\.json))?$/;
const target = path.join(os.homedir(), 'Applications/RedLine.app');

async function build() {
  const [folder] = await packager({
    dir: __dirname,
    out: path.join(__dirname, 'dist'),
    overwrite: true,
    platform: 'darwin',
    icon: path.join(__dirname, 'icon.icns'),
    appBundleId: 'com.github.tehioant.redline',
    appCategoryType: 'public.app-category.developer-tools',
    ignore: file => !NEEDED.test(file),
  });
  const built = path.join(folder, 'RedLine.app');
  // Electron's own signature doesn't cover the changes made to it. This one names nobody, so it only suits this Mac.
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', built]);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.rmSync(target, { recursive: true, force: true });
  fs.renameSync(built, target);
  console.log(`RedLine is in ${target}. If it was open, quit it and open it again.`);
}

build();
