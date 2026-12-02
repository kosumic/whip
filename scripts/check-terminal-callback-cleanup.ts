// Compile and execute the actual generated native callback entry points. This
// exercises native ownership on success, conversion/callback failures, and
// after the callback has been cleared. Only the JSI runtime is substituted.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const source = readFileSync('packages/react-native-whip-ssh/cpp/generated/whip_ssh.cpp', 'utf8');
const bufferHeader = readFileSync('node_modules/uniffi-bindgen-react-native/cpp/includes/RustBuffer.h', 'utf8');
const bufferStart = bufferHeader.indexOf('struct RustBuffer {');
if (bufferStart < 0) throw new Error('Missing generated RustBuffer ABI');
const buffer = bufferHeader.slice(bufferStart, bufferHeader.indexOf('};', bufferStart) + 2);
const callbacks = ['terminaldeliveryeventsinkmethod0', 'herdrterminaleventsinkmethod0', 'whipssheventsinkmethod1', 'whipssheventsinkmethod2'];
const tests: string[] = [];
function extractFunction(name: string, namespace: number) {
  const signature = `static void ${name}(`;
  const start = source.indexOf(signature, namespace);
  const open = source.indexOf('{', start);
  if (start < 0 || open < 0) throw new Error(`Missing native callback entry ${name}`);
  let depth = 1;
  let end = open + 1;
  for (; end < source.length && depth; end += 1) {
    if (source[end] === '{') depth += 1;
    else if (source[end] === '}') depth -= 1;
  }
  if (depth) throw new Error(`Unclosed callback ${name}`);
  const parameters = source.slice(start + signature.length, open).trim().replace(/\)$/, '');
  return { parameters, code: source.slice(start, end) };
}
const bodies = callbacks.map((name, index) => {
  const namespace = source.indexOf(`callbackinterface${name}::`);
  if (namespace < 0) throw new Error(`Missing callback ${name}`);
  const { parameters, code } = extractFunction('callback', namespace);
  const body = extractFunction('body', namespace);
  const declarations = parameters.split(',').map(value => value.trim());
  const inputs = declarations.map(declaration => {
    const variable = /([a-zA-Z_]\w*)$/.exec(declaration)?.[1];
    if (!variable) throw new Error(`Unknown parameter ${declaration}`);
    return { variable, owned: declaration.startsWith('RustBuffer '), pointer: declaration.includes('*') };
  });
  const arguments_ = inputs.map(input => input.owned ? 'own()' : input.variable === 'uniffi_call_status' ? '&status' : input.pointer ? 'nullptr' : '1').join(', ');
  const forwarded = inputs.map(input => input.variable).join(', ');
  const checks = inputs.filter(input => !input.owned).map(input =>
    `assert(${input.variable} == ${input.variable === 'uniffi_call_status' ? '&status' : input.pointer ? 'nullptr' : '1'});`).join('\n');
  const bufferCount = inputs.filter(input => input.owned).length;
  tests.push(`test${index}::run();`);
  return `namespace test${index} {
static std::function<void(${parameters})> rsLambda = nullptr;
${body.code}
${code}
void run() {
  RustCallStatus status{};
  for (int i = 0; i < 1000; ++i) { callback(${arguments_}); assert(allocations.empty()); }
  jsi::Runtime rt;
  auto invoker = std::make_shared<uniffi_runtime::UniffiCallInvoker>();
  auto value = std::make_shared<jsi::Value>();
  int calls = 0;
  rsLambda = [&](${parameters}) {
    ++calls;
    ${checks}
    assert(allocations.size() == ${bufferCount});
    body(rt, invoker, value, ${forwarded});
  };
  for (int i = 0; i < 1000; ++i) { callback(${arguments_}); assert(allocations.empty()); }
  assert(calls == 1000);
  callbackError = true;
  callback(${arguments_});
  assert(status.code != UNIFFI_CALL_STATUS_OK && allocations.empty());
  callbackError = false;
  throwCallback = true;
  try { callback(${arguments_}); assert(false); } catch (const jsi::JSError &) {}
  assert(allocations.empty());
  throwCallback = false;
  for (int i = 1; i <= ${bufferCount}; ++i) {
    throwConversion = i;
    try { callback(${arguments_}); assert(false); } catch (const std::runtime_error &) {}
    assert(allocations.empty());
  }
  throwConversion = 0;
  rsLambda = nullptr;
  callback(${arguments_});
  assert(allocations.empty());
}
}`;
});
const cpp = `#include <cassert>
#include <cstdint>
#include <functional>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <type_traits>
#include <unordered_set>
${buffer}
struct RustCallStatus { int code = 0; };
constexpr int UNIFFI_CALL_STATUS_OK = 0;
static bool callbackError = false;
static bool throwCallback = false;
static int throwConversion = 0;
static std::unordered_set<uint8_t *> allocations;
static RustBuffer own() { auto data = new uint8_t[64]; allocations.insert(data); return {64,64,data}; }
namespace jsi {
struct Runtime {};
struct JSError : std::runtime_error { using std::runtime_error::runtime_error; };
struct Value {
  Value asObject(Runtime &) { return {}; }
  Value asFunction(Runtime &) { return {}; }
  template<typename... Args> Value call(Runtime &, Args...) {
    assert(!allocations.empty());
    if (throwCallback) throw JSError("callback failed");
    return {};
  }
};
}
namespace facebook { namespace jsi = ::jsi; }
namespace uniffi_runtime { struct UniffiCallInvoker {}; }
template<typename T> struct Bridging {
  static jsi::Value toJs(jsi::Runtime &, std::shared_ptr<uniffi_runtime::UniffiCallInvoker>, T value) {
    if constexpr (std::is_same_v<T, RustBuffer>) {
      assert(allocations.contains(value.data));
      if (throwConversion > 0 && --throwConversion == 0) throw std::runtime_error("conversion failed");
    }
    return {};
  }
  static void copyFromJs(jsi::Runtime &, std::shared_ptr<uniffi_runtime::UniffiCallInvoker>, jsi::Value, RustCallStatus *status) {
    status->code = callbackError ? 2 : UNIFFI_CALL_STATUS_OK;
  }
  static void rustbuffer_free(RustBuffer value) { assert(allocations.erase(value.data) == 1); delete[] value.data; }
};
namespace uniffi_jsi { using ::Bridging; }
namespace uniffi::whip_ssh { using ::Bridging; }
${bodies.join('\n')}
int main() { ${tests.join('\n')} return allocations.empty() ? 0 : 1; }
`;
const directory = mkdtempSync(join(tmpdir(), 'whip-native-callbacks-'));
try {
  const file = join(directory, 'callbacks.cpp');
  const binary = join(directory, 'callbacks');
  writeFileSync(file, cpp);
  execFileSync(process.argv[2] || process.env.CXX || 'c++', ['-std=c++20', '-O2', '-Wall', '-Wextra', '-Werror', '-Wno-unused-parameter', file, '-o', binary], { stdio: 'inherit' });
  execFileSync(binary, [], { stdio: 'inherit' });
  console.log('Native callback ownership: four generated entry points, repeated live calls, conversion/callback failures, and teardown; zero outstanding buffers.');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
