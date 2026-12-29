const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

let pkgVersion = '10.1.0';
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
  if (pkg && pkg.version) pkgVersion = String(pkg.version).trim();
} catch {}

const BASE_VERSION = pkgVersion.startsWith('v') ? pkgVersion : `v${pkgVersion}`;

let buildCode = '';
try {
  const vj = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));
  if (vj && vj.build) buildCode = String(vj.build).trim();
} catch {}

if (!buildCode && fs.existsSync(path.join(__dirname, '.git'))) {
  try {
    buildCode = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: __dirname,
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    }).trim();
  } catch {}
}

const APP_VERSION = buildCode ? `${BASE_VERSION} (${buildCode})` : BASE_VERSION;

module.exports = {
  BASE_VERSION,
  BUILD_CODE: buildCode,
  APP_VERSION
};
