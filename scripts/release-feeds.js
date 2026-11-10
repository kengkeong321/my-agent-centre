#!/usr/bin/env node
// Writes the two update feeds for a Tauri release, next to ClaudeDevTool-Setup.exe and its .sig:
//   latest.json  tauri-plugin-updater (installed Tauri builds): version, signature, download URL;
//   latest.yml   electron-updater (installed Electron builds): version, sha512 and size of the same
//                installer, so an Electron copy updates into the Tauri build (the cut-over).
// Usage: node scripts/release-feeds.js <assets folder> <version>
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const [dir, version] = process.argv.slice(2);
if (!dir || !/^\d+\.\d+\.\d+$/.test(version || '')) {
  console.error('usage: node scripts/release-feeds.js <assets folder> <x.y.z>');
  process.exit(2);
}
const REPO = 'kengkeong321/my-agent-centre-releases';
const EXE = 'ClaudeDevTool-Setup.exe';
const exe = path.join(dir, EXE);
const bytes = fs.readFileSync(exe);
const url = `https://github.com/${REPO}/releases/download/v${version}/${EXE}`;
const now = new Date().toISOString();

const signature = fs.readFileSync(`${exe}.sig`, 'utf8').trim();
const platform = { signature, url };
fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify({
  version,
  notes: '',
  pub_date: now,
  platforms: { 'windows-x86_64': platform, 'windows-x86_64-nsis': platform },
}, null, 2));

// electron-updater: sha512 is base64; files[] is what it downloads; path/sha512 are the legacy fields.
const sha512 = crypto.createHash('sha512').update(bytes).digest('base64');
fs.writeFileSync(path.join(dir, 'latest.yml'), [
  `version: ${version}`,
  'files:',
  `  - url: ${EXE}`,
  `    sha512: ${sha512}`,
  `    size: ${bytes.length}`,
  `path: ${EXE}`,
  `sha512: ${sha512}`,
  `releaseDate: '${now}'`,
  '',
].join('\n'));
console.log(`latest.json and latest.yml written for ${version} (${bytes.length} bytes)`);
