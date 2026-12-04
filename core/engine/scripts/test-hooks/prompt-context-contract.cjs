#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { HARNESS_ROOT } = require('../lib/harness-root.cjs');

const routerPath = path.join(HARNESS_ROOT, 'core', 'engine', 'scripts', 'hooks', 'prompt-context.cjs');
const ruleLoaderPath = path.join(HARNESS_ROOT, 'core', 'engine', 'scripts', 'rule-loader.cjs');
const memoryHookPath = path.join(HARNESS_ROOT, 'core', 'engine', 'scripts', 'memory-retrieve-hook.cjs');
const frustrationPath = path.join(HARNESS_ROOT, 'core', 'engine', 'scripts', 'hooks', 'frustration-detector.cjs');

function promptPayload() {
  return {
    hook_event_name: 'UserPromptSubmit',
    prompt: '请审计 harness memory hook。',
    cwd: HARNESS_ROOT,
    session_id: 'prompt-context-contract',
  };
}

function context(text) {
  return {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: text,
    },
  };
}

function assertSingleParseAndMergedOutput() {
  const router = require(routerPath);
  let reads = 0;
  let ruleCalls = 0;
  let memoryCalls = 0;
  let frustrationCalls = 0;
  let observerCalls = 0;
  let stdout = '';
  let routedPayload = null;
  const payload = promptPayload();

  router.main({
    readStdinRaw() {
      reads += 1;
      return JSON.stringify(payload);
    },
    ruleContext(input) {
      ruleCalls += 1;
      routedPayload = input;
      assert.deepEqual(input, payload, 'router must parse the complete payload');
      return context('[rule-loader] Harness rule capsule:\n[ L1 ] docs/rules/05-harness.md');
    },
    memoryContext(input) {
      memoryCalls += 1;
      assert.equal(input, routedPayload, 'memory retrieval must reuse the single parsed payload object');
      return context('[memory] prior evidence [source=test; key=memory/provenance]');
    },
    frustrationContext(input) {
      frustrationCalls += 1;
      assert.equal(input, routedPayload, 'frustration detection must reuse the single parsed payload object');
      return context('[frustration-detector] 【强制模式切换】切换到 根因分析 模式。');
    },
    promptObserver(input) {
      observerCalls += 1;
      assert.equal(input, routedPayload, 'prompt observer must reuse the single parsed payload object');
      return { ok: true, actions: [] };
    },
    writeStdout(value) { stdout += value; },
  });

  assert.equal(reads, 1, 'UserPromptSubmit stdin must be read exactly once');
  assert.equal(ruleCalls, 1, 'rule context must be evaluated exactly once');
  assert.equal(memoryCalls, 1, 'memory context must be evaluated exactly once');
  assert.equal(frustrationCalls, 1, 'frustration context must be evaluated exactly once');
  assert.equal(observerCalls, 1, 'prompt observer must be evaluated exactly once in-process');
  const output = JSON.parse(stdout);
  assert.equal(output.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(output.hookSpecificOutput.additionalContext, /Harness rule capsule/,
    'rule capsule was lost during merge');
  assert.match(output.hookSpecificOutput.additionalContext, /source=test; key=memory\/provenance/,
    'memory provenance was lost during merge');
  assert.match(output.hookSpecificOutput.additionalContext, /frustration-detector.*根因分析/,
    'frustration mode-switch context was lost during merge');
}

function assertFailOpenIsolation() {
  const router = require(routerPath);
  const payload = promptPayload();
  const diagnostics = [];
  const output = router.combinePromptContext(payload, {
    ruleContext() { throw new Error('rule fixture failure'); },
    memoryContext() { return context('[memory] surviving provenance'); },
    frustrationContext() { throw new Error('frustration fixture failure'); },
    onDiagnostic(source, error) { diagnostics.push({ source, message: error.message }); },
    promptObserver() { throw new Error('observer fixture failure'); },
  });

  assert.match(output?.hookSpecificOutput?.additionalContext || '', /surviving provenance/,
    'one failed source must not suppress valid context from the other source');
  assert.ok(diagnostics.some(item => item.source === 'rule-loader'
      && item.message === 'rule fixture failure'),
  'rule provider failure must be visible and fail-open');
  assert.ok(diagnostics.some(item => item.source === 'prompt-observer'
      && item.message === 'observer fixture failure'),
  'prompt observer failure must be visible and fail-open');
  assert.ok(diagnostics.some(item => item.source === 'frustration-detector'
      && item.message === 'frustration fixture failure'),
  'frustration provider failure must be visible and fail-open');

  const empty = router.combinePromptContext(payload, {
    ruleContext() { throw new Error('rule down'); },
    memoryContext() { throw new Error('memory down'); },
    frustrationContext() { return null; },
    onDiagnostic() {},
  });
  assert.equal(empty, null, 'both failed sources must fail open without malformed hook output');
}

function assertAggregateBudgetAndDeduplication() {
  const router = require(routerPath);
  const duplicate = `[rule-loader] ${'R'.repeat(110)}`;
  const output = router.combinePromptContext(promptPayload(), {
    ruleContext() { return context(duplicate); },
    memoryContext() { return context(duplicate); },
    frustrationContext() { return context(`[frustration-detector] ${'F'.repeat(110)}`); },
    promptObserver() { return { ok: true, actions: [] }; },
    maxContextChars: 180,
  });
  const text = output?.hookSpecificOutput?.additionalContext || '';
  assert.ok(text.length <= 180, `aggregate prompt context exceeded budget: ${text.length}`);
  assert.equal(text.split('[rule-loader]').length - 1, 1,
    'identical provider context must be emitted only once');
  assert.match(text, /context truncated/,
    'budget truncation must be explicit instead of silently cutting context');
}

function assertWorkflowDiscovery() {
  const { combinePromptContext } = require(routerPath);
  const input = { ...promptPayload(), prompt: '' };
  const deps = { ruleContext: () => null, memoryContext: () => null, frustrationContext: () => null, promptObserver: () => {} };
  const lookup = prompt => combinePromptContext({ ...input, prompt }, deps)?.hookSpecificOutput.additionalContext;
  for (const prompt of ['使用工作流开发 FIR', 'Workflow: review changes', '代码质量', 'workflow 有哪些？', '不用工作流']) {
    const block = lookup(prompt);
    assert.match(block, /hdl-coding-dag-workflow/);
    assert.match(block, /询问、否定或示例只答原问题/);
    assert.match(block, /无执行器/);
  }
  assert.equal(lookup('解释一下接口'), undefined);
  assert.equal(lookup('myworkflowfile.txt'), undefined);
}

function assertFrustrationContextIsRequireSafeAndReadOnly() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-frustration-readonly-'));
  const stateFile = path.join(root, 'runtime-state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ failureCount: 0, failureHistory: [], toolCalls: [] }), 'utf8');
  const before = fs.readFileSync(stateFile, 'utf8');
  const previous = {
    runtime: process.env.HARNESS_RUNTIME_STATE_FILE,
    noPersist: process.env.HARNESS_NO_PERSIST,
    noPersistNew: process.env.HARNESS_NO_PERSIST,
  };
  try {
    process.env.HARNESS_RUNTIME_STATE_FILE = stateFile;
    process.env.HARNESS_NO_PERSIST = '1';
    process.env.HARNESS_NO_PERSIST = '1';
    delete require.cache[require.resolve(frustrationPath)];
    const detector = require(frustrationPath);
    assert.equal(typeof detector.retrieveContext, 'function',
      'frustration detector must expose a require-safe Hook context interface');

    let writes = 0;
    let signals = 0;
    const output = detector.retrieveContext({
      hook_event_name: 'UserPromptSubmit',
      prompt: '还是不行',
      cwd: HARNESS_ROOT,
      session_id: 'prompt-frustration-readonly',
    }, {
      persist: false,
      readState: () => ({ failureCount: 0, failureHistory: [], toolCalls: [] }),
      updateState: () => { writes += 1; },
      emitSignal: () => { signals += 1; },
    });
    assert.match(output?.hookSpecificOutput?.additionalContext || '', /强制模式切换.*根因分析/,
      'frustration Hook interface did not emit the expected mode-switch context');
    assert.equal(writes, 0, 'read-only frustration retrieval wrote runtime state');
    assert.equal(signals, 0, 'read-only frustration retrieval emitted telemetry');
    assert.equal(fs.readFileSync(stateFile, 'utf8'), before,
      'requiring or invoking the read-only frustration provider changed runtime state');
    assert.equal(detector.retrieveContext({
      hook_event_name: 'UserPromptSubmit',
      prompt: '请审计 harness memory hook。',
    }, { persist: false, readState: () => ({ failureCount: 0, toolCalls: [] }) }), null,
    'neutral prompt unexpectedly emitted frustration context');
  } finally {
    if (previous.runtime === undefined) delete process.env.HARNESS_RUNTIME_STATE_FILE;
    else process.env.HARNESS_RUNTIME_STATE_FILE = previous.runtime;
    if (previous.noPersist === undefined) delete process.env.HARNESS_NO_PERSIST;
    else process.env.HARNESS_NO_PERSIST = previous.noPersist;
    if (previous.noPersistNew === undefined) delete process.env.HARNESS_NO_PERSIST;
    else process.env.HARNESS_NO_PERSIST = previous.noPersistNew;
    delete require.cache[require.resolve(frustrationPath)];
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function assertStaleFailureEvidenceFailsClosed() {
  const previous = {
    noPersist: process.env.HARNESS_NO_PERSIST,
    noWrite: process.env.HARNESS_HOOK_NO_WRITE,
    readonly: process.env.HARNESS_VERIFY_READONLY,
    noDiag: process.env.HARNESS_NO_DIAGNOSTIC_WRITES,
    noPersistNew: process.env.HARNESS_NO_PERSIST,
    readonlyNew: process.env.HARNESS_VERIFY_READONLY,
    noDiagNew: process.env.HARNESS_NO_DIAGNOSTIC_WRITES,
  };
  try {
    delete process.env.HARNESS_NO_PERSIST;
    delete process.env.HARNESS_HOOK_NO_WRITE;
    delete process.env.HARNESS_VERIFY_READONLY;
    delete process.env.HARNESS_NO_DIAGNOSTIC_WRITES;
    delete process.env.HARNESS_NO_PERSIST;
    delete process.env.HARNESS_VERIFY_READONLY;
    delete process.env.HARNESS_NO_DIAGNOSTIC_WRITES;
    delete require.cache[require.resolve(frustrationPath)];
    const detector = require(frustrationPath);
    assert.equal(detector.detect('Run wrong_generation, wrong_owner and WrongGeneration tests').frustrated,false);
    assert.equal(detector.detect('Check a wrong-generation response under backpressure').frustrated,false);
    assert.equal(detector.detect('This result is wrong.').frustrated,true);
    assert.equal(detector.detect('Wrong!').frustrated,true);
    const at = new Date().toISOString();
    const historicalKeywords = [1,2,3].map(count => ({count,at,trigger:'wrong',suggestedMode:'根因分析'}));
    const feedbackState = {failureCount:3,failureHistory:historicalKeywords,toolCalls:[]};
    const noFailures = {total:0,repeats:0};
    const keywordDependencies = {persist:false,streak:noFailures,readState:() => feedbackState,emitSignal:() => {}};
    assert.equal(detector.evaluateSignal('继续',keywordDependencies,{sessionId:'another-session'}),null);
    const mixed = {failureCount:3,failureHistory:[{count:1,at},...historicalKeywords.slice(1)]};
    assert.equal(detector.checkToolFailure(mixed,{streak:noFailures}),null);
    const neutralPayload = (session) => ({
      hook_event_name: 'UserPromptSubmit',
      prompt: '评价一下 harness 仓库的健壮程度。',
      cwd: HARNESS_ROOT,
      session_id: session,
    });
    const staleAt = new Date(Date.now() - 19 * 24 * 60 * 60 * 1000).toISOString();
    const staleState = () => ({
      failureCount: 3,
      failureHistory: [
        { count: 1, at: staleAt, trigger: 'timeout', suggestedMode: '第一性原理' },
        { count: 2, at: staleAt, trigger: 'timeout', suggestedMode: '第一性原理' },
        { count: 3, at: staleAt, trigger: 'timeout', suggestedMode: '第一性原理' },
      ],
      toolCalls: [],
    });

    // 1) 陈旧失败证据 + 中性 prompt:不得注入强制切换,且允许持久化时必须复位计数
    let resetState = null;
    const stale = detector.retrieveContext(neutralPayload('prompt-frustration-stale'), {
      readState: staleState,
      updateState: (mutator) => { resetState = mutator(staleState()) || resetState; return resetState; },
      emitSignal: () => {},
    });
    assert.equal(stale, null,
      '19 天前的 failureCount 仍注入强制模式切换——失败证据必须有时效窗口');
    assert.equal(resetState?.failureCount, 0, '陈旧失败证据必须复位 failureCount');

    // 2) 只读模式下同样不注入,且零写入
    let writes = 0;
    const readOnly = detector.retrieveContext(neutralPayload('prompt-frustration-stale-ro'), {
      persist: false,
      readState: staleState,
      updateState: () => { writes += 1; },
      emitSignal: () => {},
    });
    assert.equal(readOnly, null, '只读模式下陈旧失败证据不得注入强制切换');
    assert.equal(writes, 0, '只读模式下陈旧证据处理不得写运行时状态');

    // 3) 新鲜失败证据必须照常触发——绊线本身不能因时效窗口失效
    const fresh = detector.retrieveContext(neutralPayload('prompt-frustration-fresh'), {
      persist: false,
      readState: () => ({
        failureCount: 3,
        failureHistory: [
          { count: 3, at: new Date(Date.now() - 5 * 60 * 1000).toISOString(), trigger: 'timeout' },
        ],
        toolCalls: [],
      }),
      updateState: () => {},
      emitSignal: () => {},
    });
    assert.match(fresh?.hookSpecificOutput?.additionalContext || '', /强制模式切换/,
      '5 分钟前的失败证据必须仍触发强制模式切换');
  } finally {
    if (previous.noPersist === undefined) delete process.env.HARNESS_NO_PERSIST;
    else process.env.HARNESS_NO_PERSIST = previous.noPersist;
    if (previous.noPersistNew === undefined) delete process.env.HARNESS_NO_PERSIST;
    else process.env.HARNESS_NO_PERSIST = previous.noPersistNew;
    if (previous.noWrite === undefined) delete process.env.HARNESS_HOOK_NO_WRITE;
    else process.env.HARNESS_HOOK_NO_WRITE = previous.noWrite;
    if (previous.readonly === undefined) delete process.env.HARNESS_VERIFY_READONLY;
    else process.env.HARNESS_VERIFY_READONLY = previous.readonly;
    if (previous.noDiag === undefined) delete process.env.HARNESS_NO_DIAGNOSTIC_WRITES;
    else process.env.HARNESS_NO_DIAGNOSTIC_WRITES = previous.noDiag;
    if (previous.noPersistNew === undefined) delete process.env.HARNESS_NO_PERSIST;
    else process.env.HARNESS_NO_PERSIST = previous.noPersistNew;
    if (previous.readonlyNew === undefined) delete process.env.HARNESS_VERIFY_READONLY;
    else process.env.HARNESS_VERIFY_READONLY = previous.readonlyNew;
    if (previous.noDiagNew === undefined) delete process.env.HARNESS_NO_DIAGNOSTIC_WRITES;
    else process.env.HARNESS_NO_DIAGNOSTIC_WRITES = previous.noDiagNew;
    delete require.cache[require.resolve(frustrationPath)];
  }
}

function assertDiagnosticQuestionTriggersMemoryRetrieval() {
  const memoryHook = require(memoryHookPath);
  const previous = process.env.HARNESS_NO_PERSIST;
  const queries = [];
  try {
    process.env.HARNESS_NO_PERSIST = '1';
    const output = memoryHook.retrieveContext({
      hook_event_name: 'UserPromptSubmit',
      prompt: '认知层是不是没有生效？',
      cwd: HARNESS_ROOT,
      session_id: 'prompt-diagnostic-memory-trigger',
    }, {
      recentlyInjected: () => false,
      markInjected: () => {},
      doMemoryQuery(query, label, scope) {
        queries.push({ query, label, scope });
        return [{
          memoryId: 'cognitive-layer-routing',
          namespace: 'learnings',
          name: 'cognitive-layer-routing',
          summary: '认知层由 rule-loader、memory-retrieve 和 frustration-detector 组成。',
          confidence: 0.9,
          source: 'test',
          sourceKey: 'learnings/cognitive-layer-routing.md',
          status: 'active',
          updatedAt: Date.now(),
        }];
      },
    });
    assert.equal(queries.length, 1, 'diagnostic effectiveness question did not trigger memory retrieval');
    assert.equal(queries[0].label, 'user');
    assert.match(output?.hookSpecificOutput?.additionalContext || '', /cognitive-layer-routing/,
      'diagnostic memory result was not injected into Hook context');
  } finally {
    if (previous === undefined) delete process.env.HARNESS_NO_PERSIST;
    else process.env.HARNESS_NO_PERSIST = previous;
  }
}

function assertRuleContextIsRequireSafeAndReadOnly() {
  const ruleLoader = require(ruleLoaderPath);
  assert.equal(typeof ruleLoader.retrieveContext, 'function',
    'rule-loader must expose a require-safe Hook context interface');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-rule-readonly-'));
  const previous = {
    memo: process.env.HARNESS_RULE_LOADER_MEMO_DIR,
    noPersist: process.env.HARNESS_NO_PERSIST,
    signal: process.env.HARNESS_RULE_SIGNAL_DISABLED,
  };
  try {
    process.env.HARNESS_RULE_LOADER_MEMO_DIR = root;
    process.env.HARNESS_NO_PERSIST = '1';
    process.env.HARNESS_RULE_SIGNAL_DISABLED = '1';
    const output = ruleLoader.retrieveContext(promptPayload());
    assert.match(output?.hookSpecificOutput?.additionalContext || '', /Harness rule capsule/,
      'rule Hook interface must preserve capsule output');
    assert.deepEqual(fs.readdirSync(root), [], 'read-only mode must not write rule injection state');
  } finally {
    if (previous.memo === undefined) delete process.env.HARNESS_RULE_LOADER_MEMO_DIR;
    else process.env.HARNESS_RULE_LOADER_MEMO_DIR = previous.memo;
    if (previous.noPersist === undefined) delete process.env.HARNESS_NO_PERSIST;
    else process.env.HARNESS_NO_PERSIST = previous.noPersist;
    if (previous.noPersistNew === undefined) delete process.env.HARNESS_NO_PERSIST;
    else process.env.HARNESS_NO_PERSIST = previous.noPersistNew;
    if (previous.signal === undefined) delete process.env.HARNESS_RULE_SIGNAL_DISABLED;
    else process.env.HARNESS_RULE_SIGNAL_DISABLED = previous.signal;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

try {
  assertSingleParseAndMergedOutput();
  assertWorkflowDiscovery();
  assertFailOpenIsolation();
  assertAggregateBudgetAndDeduplication();
  assertRuleContextIsRequireSafeAndReadOnly();
  assertFrustrationContextIsRequireSafeAndReadOnly();
  assertStaleFailureEvidenceFailsClosed();
  assertDiagnosticQuestionTriggersMemoryRetrieval();
  process.stdout.write('PROMPT_CONTEXT_RESULT: PASS\n');
} catch (error) {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
}
