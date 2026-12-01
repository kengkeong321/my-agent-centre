#!/usr/bin/env node
// Writes the update feed for a Tauri release, next to DevTool-Setup.exe and its .sig:
//   latest.json  tauri-plugin-updater (installed builds): version, signature, download URL.
// Usage: node scripts/release-feeds.js <assets folder> <version>
'use strict';
const fs = require('fs');
const path = require('path');

const [dir, version] = process.argv.slice(2);
if (!dir || !/^\d+\.\d+\.\d+$/.test(version || '')) {
  console.error('usage: node scripts/release-feeds.js <assets folder> <x.y.z>');
  process.exit(2);
}
// The setup downloads from the source repository's releases; the old releases repo serves this same
// latest.json during the migration, so its installed copies download from here too.
const REPO = 'kengkeong321/my-agent-centre';
const EXE = 'DevTool-Setup.exe';
const exe = path.join(dir, EXE);
const url = `https://github.com/${REPO}/releases/download/v${version}/${EXE}`;

const signature = fs.readFileSync(`${exe}.sig`, 'utf8').trim();
const platform = { signature, url };
fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify({
  version,
  notes: '',
  pub_date: new Date().toISOString(),
  platforms: { 'windows-x86_64': platform, 'windows-x86_64-nsis': platform },
}, null, 2));
console.log(`latest.json written for ${version}`);
