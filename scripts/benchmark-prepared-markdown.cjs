/* eslint-env node */
/* Desktop benchmark of the former JS pipeline and current Rust owner.
 * Run after building native test dependencies, inside nix develop.
 * N-API is a local bridge proxy; results are not phone/JSI UI measurements.
 */
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const Module = require('node:module');
const { performance } = require('node:perf_hooks');
const { transformSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const rust = path.join(root, 'packages/react-native-whip-ssh/rust');
const output = path.join(root, '.codex-prepared-markdown-benchmark');
const baseline = 'aec947970a4b31ee7a94ed27c1b726a37231956d';
fs.mkdirSync(output, { recursive: true });
const previous = name => cp.execFileSync('git', ['show', `${baseline}:${name}`], { cwd: root, encoding: 'utf8' });
const speech = fs.readFileSync(path.join(rust, 'src/chat_speech.rs'), 'utf8');
const oldSpeech = previous('packages/react-native-whip-ssh/rust/src/chat_speech.rs');
const captions = fs.readFileSync(path.join(rust, 'src/speech_captions/presentation.rs'), 'utf8');
const oldPresentation = previous('packages/react-native-whip-ssh/rust/src/speech_captions/presentation.rs');
const oldFunction = oldPresentation.slice(oldPresentation.indexOf('pub fn chat_speech_presentation('), oldPresentation.indexOf('\n/// # Safety', oldPresentation.indexOf('pub fn chat_speech_presentation(')))
  .replace('pub fn chat_speech_presentation(', 'fn legacy_speech_presentation(')
  .replace('crate::chat_speech::mapped_prose', 'legacy_chat_speech::mapped_prose')
  .replace('!snapshot.active()', 'matches!(snapshot.phase, Phase::Finished | Phase::Cancelled)');
const probe = `
#![allow(dead_code, reason = "The standalone probe includes only the Markdown owners from the application.")]
uniffi::setup_scaffolding!("whip_ssh");
#[path = "${rust}/src/prepared_markdown/mod.rs"] mod prepared_markdown;
#[path = "${rust}/src/rich_text_html.rs"] mod rich_text_html;
#[path = "${rust}/src/test_allocations.rs"] mod test_allocations;
mod chat_speech { ${speech.slice(speech.indexOf('pub(crate) fn spoken_prose'), speech.indexOf('pub(crate) fn transcript_message'))} }
mod legacy_chat_speech { ${oldSpeech.slice(oldSpeech.indexOf('pub(crate) fn spoken_prose'), oldSpeech.indexOf('pub(crate) fn transcript_message'))} }
mod speech_captions { pub mod presentation { use serde::{Deserialize,Serialize}; ${captions.slice(captions.indexOf('#[derive'), captions.indexOf('impl Snapshot'))} } }
use speech_captions::presentation::{Snapshot,Phase,WordRange};
${oldFunction}
static OWNER: std::sync::LazyLock<std::sync::Arc<prepared_markdown::PreparedMarkdown>> = std::sync::LazyLock::new(prepared_markdown::PreparedMarkdown::new);
#[unsafe(no_mangle)]
pub unsafe extern "C" fn probe_json(input: *const std::ffi::c_char) -> *mut std::ffi::c_char {
    let input = unsafe { std::ffi::CStr::from_ptr(input) }.to_str().unwrap();
    let ((result, transforms), elapsed, allocations, bytes) = test_allocations::measured(|| {
        prepared_markdown::metrics::take();
        let request: serde_json::Value = serde_json::from_str(input).unwrap();
        let source = || request["source"].as_str().unwrap().to_owned();
        let result = match request["action"].as_str().unwrap() {
            "html" => { let html = rich_text_html::convert_rich_text_html(source());
                serde_json::json!({"content":html.content,"fragmentPrefix":html.fragment_prefix,"protectedFragments":html.protected_fragments}).to_string() },
            "speech" => { prepared_markdown::metrics::note(|counts| counts.speech_remaps += 1); legacy_speech_presentation(source(),request["snapshot"].to_string()) },
            "prose" => chat_speech::spoken_prose(&source()),
            "construct" => { std::sync::LazyLock::force(&OWNER); "null".into() },
            "prepare" => OWNER.prepare(source(),true,1,"null".into()),
            "rewrite" => OWNER.rewrite_images(1,1,request["replacements"].to_string()),
            "bind" => OWNER.bind_speech(1,request["snapshot"].to_string()).to_string(),
            "project" => OWNER.project(1,1,request["tick"].to_string()),
            "dispose" => { OWNER.dispose(); "null".into() },
            _ => panic!("unknown probe operation"),
        };
        (result, prepared_markdown::metrics::take())
    });
    std::ffi::CString::new(serde_json::json!({"result":result,"elapsedNs":elapsed,"allocations":allocations,"allocatedBytes":bytes,"transforms":transforms}).to_string()).unwrap().into_raw()
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn probe_free(value: *mut std::ffi::c_char) { drop(unsafe { std::ffi::CString::from_raw(value) }); }
`;
const probeSource = path.join(output, 'probe.rs');
fs.writeFileSync(probeSource, probe);
const dependencyDirs = [];
const conventional = path.join(rust, 'target/debug/deps');
if (fs.existsSync(conventional)) dependencyDirs.push(conventional);
const build = path.join(rust, 'target/debug/build');
if (fs.existsSync(build)) for (const pkg of fs.readdirSync(build)) {
  const pkgDir = path.join(build, pkg);
  if (!fs.statSync(pkgDir).isDirectory()) continue;
  for (const hash of fs.readdirSync(pkgDir)) {
    const dir = path.join(pkgDir, hash, 'out');
    if (fs.existsSync(dir)) dependencyDirs.push(dir);
  }
}
const library = path.join(output, process.platform === 'darwin' ? 'libprobe.dylib' : 'libprobe.so');
const nativeTests = process.argv.includes('--native-tests');
const executable = path.join(output, 'markdown-tests');
// Use one successfully built dependency graph. Choosing each crate by mtime can
// combine incompatible serde feature hashes when other agents build in parallel.
const nativeBuild = path.join(build, 'whip-ssh');
const graphs = fs.existsSync(nativeBuild) ? fs.readdirSync(nativeBuild).map(hash => ({
  file: path.join(nativeBuild, hash, 'fingerprint/test-lib-whip_ssh.json'),
  executable: path.join(nativeBuild, hash, `out/whip_ssh-${hash}`),
})).filter(candidate => fs.existsSync(candidate.file) && fs.existsSync(candidate.executable)) : [];
graphs.sort((a, b) => fs.statSync(b.file).mtimeMs - fs.statSync(a.file).mtimeMs);
const graph = graphs[0] ? JSON.parse(fs.readFileSync(graphs[0].file, 'utf8')) : undefined;
const compile = ['--edition=2024', '--cfg=test', ...(nativeTests ? ['--test'] : ['--crate-type=cdylib']), '-O', '--crate-name', 'whip_ssh', probeSource, '-o', nativeTests ? executable : library];
for (const dir of dependencyDirs) compile.push('-L', `dependency=${dir}`);
for (const name of ['uniffi', 'html5ever', 'scraper', 'serde', 'serde_json', 'parking_lot', 'fancy_regex']) {
  const candidates = dependencyDirs.flatMap(dir => fs.readdirSync(dir)
    .filter(file => file.startsWith(`lib${name}-`) && file.endsWith('.rlib')).map(file => path.join(dir, file)));
  candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  const dependency = graph && graph.deps.find(item => item[1] === name);
  const fingerprint = dependency ? dependency[3] : undefined;
  if (fingerprint !== undefined) candidates.sort((a, b) => {
    const matches = candidate => {
      const file = path.resolve(path.dirname(candidate), `../fingerprint/lib-${name}`);
      return fs.existsSync(file) && Number(Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex').readBigUInt64LE()) === fingerprint;
    };
    return Number(matches(b)) - Number(matches(a));
  });
  if (!candidates[0]) throw new Error(`Build native test dependencies first: missing ${name}`);
  compile.push('--extern', `${name}=${candidates[0]}`);
}
cp.execFileSync('rustc', compile, { cwd: rust, stdio: ['ignore', 'ignore', 'inherit'], env: Object.assign({}, process.env, {
  CARGO_MANIFEST_DIR: rust, CARGO_PKG_NAME: 'whip-ssh', CARGO_CRATE_NAME: 'whip_ssh', CARGO_PKG_VERSION: '0.1.0',
}) });
if (nativeTests) {
  cp.execFileSync(executable, ['--nocapture'], { stdio: 'inherit' });
  process.exit(0);
}
const shimSource = path.join(output, 'shim.c');
fs.writeFileSync(shimSource, `
#include <node_api.h>
#include <stdlib.h>
extern char *probe_json(const char *input);
extern void probe_free(char *value);
static napi_value call(napi_env env, napi_callback_info info) {
  size_t argc = 1, length = 0; napi_value input, result;
  napi_get_cb_info(env, info, &argc, &input, NULL, NULL);
  napi_get_value_string_utf8(env, input, NULL, 0, &length);
  char *buffer = malloc(length + 1);
  napi_get_value_string_utf8(env, input, buffer, length + 1, &length);
  char *output = probe_json(buffer); free(buffer);
  napi_create_string_utf8(env, output, NAPI_AUTO_LENGTH, &result); probe_free(output);
  return result;
}
static napi_value init(napi_env env, napi_value exports) {
  napi_value function; napi_create_function(env, "call", NAPI_AUTO_LENGTH, call, NULL, &function); return function;
}
NAPI_MODULE(prepared_markdown_probe, init)
`);
const include = path.resolve(path.dirname(fs.realpathSync(process.execPath)), '../include/node');
const addon = path.join(output, 'probe.node');
cp.execFileSync('cc', ['-shared', '-fPIC', '-I', include, shimSource, library, '-o', addon,
  ...(process.platform === 'darwin' ? ['-undefined', 'dynamic_lookup'] : [`-Wl,-rpath,${output}`])], { stdio: 'inherit' });
const native = require(addon);
let stats;
function call(request) {
  const response = JSON.parse(native(JSON.stringify(request)));
  if (stats) {
    stats.ffiCalls += 1;
    stats.rustElapsedNs += response.elapsedNs;
    stats.rustAllocations += response.allocations;
    stats.rustAllocatedBytes += response.allocatedBytes;
    for (const [key, count] of Object.entries(response.transforms)) stats.nativeTransforms[key] += count;
  }
  return response.result;
}
function load(source, name) {
  const loaded = new Module(path.join(output, name), module);
  loaded.paths = Module._nodeModulePaths(root);
  loaded._compile(transformSync(source, { loader: 'ts', format: 'cjs' }).code, path.join(output, name));
  return loaded.exports;
}
global.__markdownBenchmarkHtml = input => JSON.parse(call({ action: 'html', source: input }));
const legacy = load(previous('src/lib/richTextMarkdown.ts').replace("import { convertRichTextHtml } from 'react-native-whip-ssh';", 'const convertRichTextHtml = global.__markdownBenchmarkHtml;'), 'legacy-markdown.cjs');
const images = load(previous('src/lib/markdownRemoteLinks.ts').replace("import { parentRemotePath } from './remoteFiles';", ''), 'legacy-images.cjs');
const diagrams = load(previous('src/lib/diagramMarkdown.ts'), 'legacy-diagrams.cjs');
const paragraph = '<p>Repeated 😀 你好 e\u0301 <b>words</b> and <a href="https://example.com">links</a>.</p>\n\nMath \\(x + y\\) and \\[x^2\\]. ![Preview](./preview.png)\n\n```rust\nlet example = "<p>not HTML</p>";\n```\n\n';
const source = `${paragraph.repeat(40)}\n\`\`\`mermaid\ngraph TD; A-->B\n\`\`\`\n\n${paragraph.repeat(40)}`;
const replacements = { './preview.png': 'file:///cache/preview.png' };
const snapshot = { id: 1, lease: 1, local: null, sessionId: 'reader', hostId: 'host', paneId: 'pane', bindingTokens: ['binding'],
  messageId: 'reply', partId: 'text', text: call({ action: 'prose', source }), startUtf16: 0, spokenEndUtf16: 0,
  currentWordRangeUtf16: null, phase: 'speaking', playedFrames: 100, endReason: null };
const updates = 600;
const utteranceUnits = 2800;
function captionAt(index) {
  const cursor = Math.floor(index * snapshot.text.length / updates);
  const chunk = Math.floor(cursor / utteranceUnits);
  let start = chunk * utteranceUnits;
  let end = Math.min((chunk + 1) * utteranceUnits, snapshot.text.length);
  const low = code => code >= 0xDC00 && code <= 0xDFFF;
  const high = code => code >= 0xD800 && code <= 0xDBFF;
  if (low(snapshot.text.charCodeAt(start))) start -= 1;
  if (high(snapshot.text.charCodeAt(end - 1))) end -= 1;
  return Object.assign({}, snapshot, { id: chunk + 1, text: snapshot.text.slice(start, end), startUtf16: start,
    spokenEndUtf16: cursor, currentWordRangeUtf16: { start: cursor, end: Math.min(cursor + 4, end) } });
}
let transforms = 0;
function before(index) {
  const projection = JSON.parse(call({ action: 'speech', source, snapshot: captionAt(index) }));
  return diagrams.splitDiagramMarkdown(source).map(part => {
    if (part.type !== 'markdown') return null;
    const offset = position => legacy.richTextMarkdownOffset(part.content, position - part.start, text => {
      transforms += 1;
      return images.rewriteMarkdownImages(text, target => replacements[target]);
    });
    return { phase: projection.phase, spokenEnd: offset(projection.spokenEnd), currentWord: projection.currentWord
      && projection.currentWord.start < part.start + part.content.length && projection.currentWord.end > part.start
      ? { start: offset(projection.currentWord.start), end: offset(projection.currentWord.end) } : null };
  });
}
for (let index = 0; index < 5; index += 1) before(index);
function measure(operation) {
  stats = { ffiCalls: 0, rustElapsedNs: 0, rustAllocations: 0, rustAllocatedBytes: 0,
    nativeTransforms: { normalizations: 0, html_parses: 0, image_parses: 0, speech_remaps: 0 } };
  const started = performance.now(); operation();
  const result = Object.assign({ elapsedMs: performance.now() - started }, stats); stats = undefined; return result;
}
transforms = 0;
const beforeResult = measure(() => { for (let index = 0; index < updates; index += 1) JSON.stringify(before(index)); });
beforeResult.fullNormalizations = transforms;
beforeResult.imageParses = transforms;
beforeResult.speechRemaps = updates;
beforeResult.htmlParses = beforeResult.ffiCalls - updates;
call({ action: 'construct' });
const preparation = measure(() => {
  call({ action: 'prepare', source }); call({ action: 'rewrite', replacements }); call({ action: 'bind', snapshot: captionAt(0) });
});
let boundId = 1;
const after = measure(() => {
  for (let index = 0; index < updates; index += 1) {
    const caption = captionAt(index);
    if (caption.id !== boundId) { call({ action: 'bind', snapshot: caption }); boundId = caption.id; }
    JSON.parse(call({ action: 'project', tick: { id: caption.id, lease: 1, phase: 'speaking', spokenEndUtf16: caption.spokenEndUtf16, currentWordRangeUtf16: caption.currentWordRangeUtf16 } }));
  }
});
call({ action: 'dispose' });
console.log(JSON.stringify({ baseline, environment: { platform: process.platform, arch: process.arch, node: process.version,
  bridge: 'N-API JSON proxy; not React Native JSI', rust: 'optimized probe using existing native test dependency artifacts' },
  sourceBytes: Buffer.byteLength(source), sourceUtf16: source.length, updates, utterances: boundId, before: beforeResult, preparation, after,
  limits: 'Rust allocation counters exclude JavaScript, N-API buffers, and final measurement-envelope serialization. Handle construction is outside preparation timing.' }, null, 2));
