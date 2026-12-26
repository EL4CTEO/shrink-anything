import { extname } from 'node:path'
import { describe, expect, it } from 'vitest'
import { changesFor, digest, normalize, select } from '../src/edits.js'
import { analyzeLanguages, visitSyntax } from '../src/languages/index.js'
import { mobileDynamic } from '../src/languages/deep/mobile.js'
import type { Project } from '../src/model.js'

function project(sources: Record<string, string>): Project {
  return {
    root: '.',
    warnings: [],
    files: Object.entries(sources).map(([path, text]) => ({
      path,
      text,
      bytes: Buffer.byteLength(text),
      hash: digest(text),
      ext: extname(path),
      protected: path.startsWith('tests/'),
    })),
  }
}

async function analyze(sources: Record<string, string>) {
  const snapshot = project(sources)
  const findings = normalize(snapshot, await analyzeLanguages(snapshot, true))
  expect(snapshot.warnings).toEqual([])
  const ready = select(findings)
  const changed: Record<string, string> = {}
  for (const { path, after } of changesFor(snapshot, ready)) {
    const text = after!.toString()
    expect(await visitSyntax(path, text, () => {})).toBe(true)
    changed[path] = text
  }
  return { findings, ready, changed }
}

describe('deep Swift, Dart and Solidity edits', { timeout: 60_000 }, () => {
  it('keeps the default review-only behavior and reparses disjoint private edits', async () => {
    const swift = [
      'let title = "🍎"',
      'private func obsolete(_ value: Int) -> Int { return value * 2 }',
      'final class Holder {',
      '    private static func unusedStatic() -> String { "ok" }',
      '    private func hiddenMethod() {}',
      '    func publicMethod() {}',
      '}',
      '',
    ]
    const dart = [
      'const icon = "🎯";',
      'int _twice(int value) => value * 2;',
      'class Example {',
      '  void _hidden() {',
      '    print("quiet");',
      '  }',
      '  int _arrow() => 3;',
      '  void show() {}',
      '}',
      '',
    ]
    const sol = [
      'pragma solidity ^0.8.20;',
      'contract Counter {',
      '    function oldHeight() private view returns (uint) { return block.number; }',
      '    function visible() public pure returns (uint) { return 1; }',
      '}',
      'library Math {',
      '    function twice(uint n) private pure returns (uint) { return n * 2; }',
      '}',
      'contract Gateway {',
      '    fallback() external {}',
      '    function keep() private pure {}',
      '}',
      '',
    ]
    const files = {
      'Tools.swift': swift.join('\r\n'),
      'lib/example.dart': dart.join('\r\n'),
      'Counter.sol': sol.join('\n'),
    }
    const baseline = project(files)
    expect(select(normalize(baseline, await analyzeLanguages(baseline)))).toEqual([])
    const { ready, changed } = await analyze(files)
    expect(ready).toHaveLength(8)
    expect(changed).toEqual({
      'Tools.swift': [swift[0], swift[2], ...swift.slice(5)].join('\r\n'),
      'lib/example.dart': [dart[0], dart[2], ...dart.slice(7)].join('\r\n'),
      'Counter.sol': [sol[0], sol[1], ...sol.slice(3, 6), ...sol.slice(7)].join('\n'),
    })
  })

  it('groups dead chains, including references inside a Dart sibling body', async () => {
    const { ready, changed } = await analyze({
      'Time.swift':
        'struct Time {\n  private func delay() { pause() }\n  private func pause() {}\n  func tick() {}\n}\n',
      'math.dart': 'int _higher() => _lower();\nint _lower() { return _higher(); }\nint value() => 2;\n',
      'Ops.sol':
        'contract Ops {\n  function oldA() private pure returns (uint) { return oldB(); }\n  function oldB() private pure returns (uint) { return 1; }\n}\n',
    })
    expect(ready.map((f) => f.rule).sort()).toEqual([
      'dart.unreachable-group',
      'solidity.unreachable-group',
      'swift.unreachable-group',
    ])
    expect(ready.every((f) => f.edits?.length === 2 && f.related?.length === 1)).toBe(true)
    expect(changed).toEqual({
      'Time.swift': 'struct Time {\n  func tick() {}\n}\n',
      'math.dart': 'int value() => 2;\n',
      'Ops.sol': 'contract Ops {\n}\n',
    })
  })

  it('retains Swift attributes, non-private visibility, inherited owners, overloads, hooks and extensions', async () => {
    const { ready } = await analyze({
      'Hooks.swift': [
        'fileprivate func localOnly() {}',
        'public func visible() {}',
        'private func overload(_ value: Int) {}',
        'private func overload(_ value: String) {}',
        'private func computed(_ value: Int = make()) {}',
        'private func nested() { func inner() {} }',
        'private func escaping(_ callback: @escaping () -> Void) {}',
        '/// Keep this API',
        'private func documented() {}',
        'class Helper {',
        '  @objc private func marked() {}',
        '  private func callAsFunction() {}',
        '}',
        'final class Child: Parent {',
        '  private func inherited() {}',
        '}',
        '@objcMembers final class Bridge {',
        '  private func bridged() {}',
        '}',
        'extension Helper {',
        '  private func expanded() {}',
        '}',
      ].join('\n'),
      'Bridge.generated.swift': 'private func generated() {}',
    })
    expect(ready).toEqual([])
  })

  it('preserves Dart metadata, incomplete signatures, static wrappers, library parts and comments', async () => {
    const { ready } = await analyze({
      'service.dart': [
        "@pragma('vm:entry-point')",
        'void _marker() {}',
        '@marker()',
        '// Metadata survives the intervening comment',
        '',
        'void _separated() {}',
        'external void _extern();',
        'void exposed() {}',
        'void _optional([int value = 2]) {}',
        'class Worker {',
        '  static',
        '  void _wrapped() {}',
        '  @override',
        '  void _hook() {}',
        '  /// Preserved API',
        '  void _documented() {}',
        '  void _notEmpty() { /* keep */ }',
        '}',
        'class Derived extends Base {',
        '  int _inherited() => 2;',
        '}',
        '@marker()',
        'class Decorated {',
        '  void _decl() {}',
        '}',
      ].join('\n'),
      'part.dart': 'part of helpers;\nint _fromPart() => 2;\n',
      'models.freezed.dart': 'int _generated() => 3;',
    })
    expect(ready).toEqual([])
  })

  it('limits Solidity to explicit private pure or view definitions on plain owners', async () => {
    const { ready } = await analyze({
      'Hooks.sol': [
        'contract Vault {',
        '  modifier guarded() { _; }',
        '  function listed() public pure {}',
        '  function exposed() external payable {}',
        '  function shared() internal view returns (uint) { return 1; }',
        '  function stateful() private {}',
        '  function modified() private pure guarded {}',
        '  function initialize() private pure {}',
        '  function _beforeTokenTransfer(address from, address to, uint value) private pure {}',
        '  function documented() private pure { /* preserve */ }',
        '}',
        'abstract contract Abstract {',
        '  function waiting() internal virtual;',
        '  function internalHelper() private pure {}',
        '}',
        'contract Derived is Vault {',
        '  function inherited() private pure {}',
        '}',
        'contract TransparentProxy {',
        '  function hiddenProxy() private pure {}',
        '}',
        'contract Payments {',
        '  receive() external payable {}',
        '  function helper() private pure {}',
        '}',
      ].join('\n'),
    })
    expect(ready).toEqual([])
  })

  it('keeps protected references and propagates liveness from retained callers', async () => {
    const { ready } = await analyze({
      'Service.swift': 'private func calledSwift() { backingSwift() }\nprivate func backingSwift() {}',
      'service.dart': 'void _calledDart() => _backingDart();\nvoid _backingDart() {}',
      'Service.sol':
        'contract Service {\n  function calledSol() private pure { backingSol(); }\n  function backingSol() private pure {}\n}',
      'tests/consumer.txt': 'calledSwift _calledDart calledSol',
    })
    expect(ready).toEqual([])
  })

  it('treats reflection, symbol generation and deployment-specific dispatch in protected consumers as uncertainty', async () => {
    const { ready, findings } = await analyze({
      'Service.swift': 'private func hiddenSwift() {}',
      'service.dart': 'void _hiddenDart() {}',
      'Service.sol': 'contract Service {\n  function hiddenSol() private pure {}\n}',
      'tests/Reflect.swift': 'let selected = NSSelectorFromString(prefix + name)',
      'tests/reflect.dart': "import 'dart:mirrors';",
      'tests/Reflect.sol': 'contract Reflect { function example() external { assembly { pop(0) } } }',
    })
    expect(ready).toEqual([])
    expect(
      findings
        .filter((f) => f.evidence.join(' ').includes('Dynamic'))
        .map((f) => f.name)
        .sort(),
    ).toEqual(['_hiddenDart', 'hiddenSol', 'hiddenSwift'])
    expect(mobileDynamic('swift', '#selector(Handler.tap)')).toBe(true)
    expect(mobileDynamic('dart', "part 'models.g.dart';")).toBe(true)
    expect(mobileDynamic('solidity', 'type(Token).creationCode')).toBe(true)
    expect(mobileDynamic('solidity', 'new Wallet{salt: value}()')).toBe(true)
  })
})
