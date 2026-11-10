// Local check against real transcripts (never committed): runs main/transcript.js and main/interpret.js
// over the newest session files under %USERPROFILE%\.claude\projects and writes, into the folder given,
// list.json (the files) and <n>.json (the JS view and changes). The ignored Rust test
// golden_transcripts::real_transcripts compares itself with them:
//
//   node src-tauri/crates/cdt-logic/fixtures-gen/real.js %TEMP%\cdt-real 25
//   set CDT_REAL_DIR=%TEMP%\cdt-real && cargo test -p cdt-logic --test golden_transcripts -- --ignored
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..', '..', '..');
const { makeClassifier } = require(path.join(ROOT, 'main', 'classify'));
const { interpret, newSessionState } = require(path.join(ROOT, 'main', 'interpret'));
const { newTranscript, feed, view } = require(path.join(ROOT, 'main', 'transcript'));
const out = process.argv[2];
const n = Number(process.argv[3] || 20);
const warn = console.warn;
console.warn = () => {};
const classify = makeClassifier(require(path.join(ROOT, 'config.json')));
console.warn = warn;
const root = path.join(process.env.USERPROFILE, '.claude', 'projects');
const files = [];
for (const d of fs.readdirSync(root)) {
  try { for (const f of fs.readdirSync(path.join(root, d))) if (f.endsWith('.jsonl')) files.push(path.join(root, d, f)); } catch { /* not a folder */ }
}
files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
const picked = files.filter((f) => fs.statSync(f).size < 20e6).slice(0, n);
fs.mkdirSync(out, { recursive: true });
picked.forEach((file, i) => {
  const bytes = fs.readFileSync(file);
  const sess = newSessionState();
  const changes = [];
  for (const line of bytes.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    try { changes.push(interpret(sess, 'main', o, classify)); } catch (e) { changes.push({ threw: e.message }); }
  }
  const tools = new Map();
  const t = newTranscript();
  let v;
  try { feed(t, bytes, tools, classify); v = JSON.parse(JSON.stringify(view(t, [], tools, () => null, 100000))); } catch (e) { v = { threw: e.message }; }
  fs.writeFileSync(path.join(out, `${i}.json`), JSON.stringify({ file, changes, view: v }));
});
fs.writeFileSync(path.join(out, 'list.json'), JSON.stringify(picked));
console.log('wrote', picked.length);
