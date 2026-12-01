#!/usr/bin/env node
'use strict';

/**
 * packs/fpga/engine/hdl-redline-scanner.cjs — FPGA 专项实战红线毫秒级静态扫描器
 *
 * 将 packs/fpga/rules/01-hdl.md 中的硬核实战教训左移到毫秒级静态检查：
 *   1. nba-lhs-function-index (error):
 *      always_ff / 时序块内非阻塞赋值左值下标直接调用函数（如 r_mem[f_addr(r_cnt)] <= din），
 *      在 ModelSim 10.6c 下按 active 区自增后求值导致整表错位 1 拍，与 Vivado 综合静默不一致。
 *      （排除 $clog2 / $bits 等编译期常量系统函数）。
 *   2. gated-clock-expression (error):
 *      敏感列表边沿表达式含门控逻辑（如 posedge (clk & en)），必须改用 BUFGCE 或时钟使能。
 *   3. async-or-active-low-reset (error):
 *      非同步器模块在敏感列表中使用 negedge 异步低有效复位（红线 3 要求同步高有效 i_rst，
 *      除非模块名为 *rst_sync* / *reset_sync* 或显式标注 [CDC同步释放] / [复位同步释放]）。
 *   4. control-reg-missing-reset (warning):
 *      控制路径寄存器（*valid* / *state* / *fsm*）在时序块中赋值却无复位分支且无 [复位豁免] 注释。
 */

const fs = require('node:fs');
const path = require('node:path');

const ELAB_SYSTEM_FUNCS = new Set([
  '$clog2', '$bits', '$size', '$dimensions', '$unpacked_dimensions',
  '$left', '$right', '$low', '$high', '$increment',
]);

function maskCommentsAndStrings(src) {
  // 保持等长与换行符不变，确保行号和偏移量完全对齐原文件
  return String(src || '')
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\r\n]/g, ' '))
    .replace(/\/\/[^\r\n]*/g, (m) => ' '.repeat(m.length))
    .replace(/"(?:\\.|[^"\\\r\n])*"/g, (m) => `"${' '.repeat(Math.max(0, m.length - 2))}"`);
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function extractClockedBlocks(masked) {
  const blocks = [];
  const headerRe = /\b(always_ff|always)\s*@\s*\(/g;
  let match;
  while ((match = headerRe.exec(masked)) !== null) {
    const kw = match[1];
    const headerStart = match.index;
    const sensStart = headerRe.lastIndex;
    let pDepth = 1;
    let cursor = sensStart;
    while (cursor < masked.length && pDepth > 0) {
      const ch = masked[cursor];
      if (ch === '(') pDepth += 1;
      else if (ch === ')') pDepth -= 1;
      cursor += 1;
    }
    if (pDepth !== 0) break;
    const sens = masked.slice(sensStart, cursor - 1);
    headerRe.lastIndex = cursor;
    if (kw !== 'always_ff' && !/\b(?:posedge|negedge)\b/.test(sens)) continue;
    const bodyStart = cursor;

    // 定位对应的语句或 begin...end 块
    const after = masked.slice(bodyStart);
    const beginMatch = /^\s*begin(?:\s*:\s*[A-Za-z_][A-Za-z0-9_$]*)?\b/.exec(after);
    if (!beginMatch) {
      const semi = masked.indexOf(';', bodyStart);
      const endIdx = semi >= 0 ? semi + 1 : masked.length;
      blocks.push({ headerStart, bodyStart, endIdx, sensitivity: sens, body: masked.slice(bodyStart, endIdx) });
      continue;
    }

    let depth = 0;
    const tokenRe = /\b(begin|end)\b/g;
    tokenRe.lastIndex = bodyStart;
    let tok;
    let endIdx = masked.length;
    while ((tok = tokenRe.exec(masked)) !== null) {
      if (tok[1] === 'begin') depth += 1;
      else {
        depth -= 1;
        if (depth === 0) {
          endIdx = tokenRe.lastIndex;
          break;
        }
      }
    }
    blocks.push({ headerStart, bodyStart, endIdx, sensitivity: sens, body: masked.slice(bodyStart, endIdx) });
  }
  return blocks;
}

function extractSubscripts(lhs) {
  const subs = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < lhs.length; i += 1) {
    const ch = lhs[i];
    if (ch === '[') {
      if (depth === 0) start = i + 1;
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        subs.push(lhs.slice(start, i));
        start = -1;
      }
    }
  }
  return subs;
}

function scanContent(rawContent, filePath = '') {
  const raw = String(rawContent || '');
  const lines = raw.split(/\r?\n/);
  const masked = maskCommentsAndStrings(raw);
  const findings = [];
  const baseName = path.basename(filePath || '').toLowerCase();
  if (/(?:^tb_|_tb\.|testbench)/i.test(baseName)) {
    return { ok: true, filePath, findings: [] };
  }

  const isResetSyncModule = /(?:rst_sync|reset_sync)/i.test(baseName)
    || /\bmodule\s+[A-Za-z0-9_]*(?:rst_sync|reset_sync)[A-Za-z0-9_]*\b/i.test(masked)
    || /\[(?:CDC同步释放|复位同步释放)\]/.test(raw);

  const blocks = extractClockedBlocks(masked);
  for (const blk of blocks) {
    const headerLine = lineNumberAt(masked, blk.headerStart);
    const rawHeaderContext = lines.slice(Math.max(0, headerLine - 2), headerLine + 1).join('\n');

    // 1. 门控时钟检查: posedge/negedge 后跟括号复合位/逻辑运算
    if (/\b(?:posedge|negedge)\s*\([^)]*[&|^~?+-][^)]*\)/.test(blk.sensitivity)
        || /\b(?:posedge|negedge)\s+[A-Za-z_][A-Za-z0-9_$]*\s*[&|^]/.test(blk.sensitivity)) {
      findings.push({
        severity: 'error',
        rule: 'gated-clock-expression',
        line: headerLine,
        snippet: (lines[headerLine - 1] || '').trim().slice(0, 100),
        message: `Line ${headerLine}: Gated clock expression in sensitivity list (${blk.sensitivity.trim()}) — use BUFGCE or synchronous clock enable (01-hdl.md).`,
      });
    }

    // 2. 异步低有效复位检查 (红线 3)
    if (/\bnegedge\s+[A-Za-z_][A-Za-z0-9_$]*/.test(blk.sensitivity)
        && /\b(?:rst|reset)/i.test(blk.sensitivity)
        && !isResetSyncModule
        && !/\[(?:CDC同步释放|复位同步释放)\]/.test(rawHeaderContext)) {
      findings.push({
        severity: 'error',
        rule: 'async-or-active-low-reset',
        line: headerLine,
        snippet: (lines[headerLine - 1] || '').trim().slice(0, 100),
        message: `Line ${headerLine}: Asynchronous/negedge reset (${blk.sensitivity.trim()}) violates Redline 3 — use synchronous active-high i_rst (or annotate reset synchronizers with // [CDC同步释放]).`,
      });
    }

    // 3. NBA 左值数组下标直接函数调用检查 (01-hdl.md §8: ModelSim 10.6c 错位 1 拍)
    const stmtRe = /([^;{}]+?)<=/g;
    let sm;
    while ((sm = stmtRe.exec(blk.body)) !== null) {
      const rawPrefix = sm[1];
      // 剥离 if (...) / else / case 分支标签，只保留真正的左值目标表达式
      let lhs = rawPrefix;
      // 反复剥离前导 begin / else / if (...) / )
      let prev;
      do {
        prev = lhs;
        lhs = lhs
          .replace(/^\s*\b(?:begin|else)\b(?:\s*:\s*[A-Za-z_][A-Za-z0-9_$]*)?\s*/, '')
          .replace(/^\s*\bif\s*\([^()]*\)\s*/, '');
      } while (lhs !== prev);
      const lastCloser = Math.max(lhs.lastIndexOf(')'), lhs.lastIndexOf(':'));
      if (lastCloser >= 0 && !lhs.slice(0, lastCloser).includes('[')) {
        lhs = lhs.slice(lastCloser + 1);
      }
      lhs = lhs.trim();
      if (!lhs.includes('[')) continue;

      const absOffset = blk.bodyStart + sm.index + (rawPrefix.length - lhs.length);
      const lineNum = lineNumberAt(masked, absOffset);
      for (const sub of extractSubscripts(lhs)) {
        const fnRe = /(\$?[A-Za-z_][A-Za-z0-9_$]*)\s*\(/g;
        let fm;
        while ((fm = fnRe.exec(sub)) !== null) {
          const fnName = fm[1];
          if (ELAB_SYSTEM_FUNCS.has(fnName.toLowerCase())) continue;
          findings.push({
            severity: 'error',
            rule: 'nba-lhs-function-index',
            line: lineNum,
            snippet: (lines[lineNum - 1] || '').trim().slice(0, 100),
            message: `Line ${lineNum}: Non-blocking assignment LHS subscript calls function "${fnName}(...)" — causes 1-cycle shift mismatch between ModelSim 10.6c and Vivado synthesis (01-hdl.md §8). Assign index to an intermediate wire first.`,
          });
        }
      }
    }

    // 4. 控制寄存器无复位且无 [复位豁免] 提示 (warning)
    const hasResetBranch = /\bif\s*\(\s*[!~]?\s*[A-Za-z_0-9$]*(?:rst|reset)[A-Za-z_0-9$]*\b/i.test(blk.body);
    const rawBlockText = raw.slice(blk.headerStart, blk.endIdx);
    if (!hasResetBranch && !/\[复位豁免\]/.test(rawBlockText)) {
      const ctrlMatch = /\b([A-Za-z_0-9$]*(?:valid|state|fsm)[A-Za-z_0-9$]*)\s*(?:\[[^\]]*\])?\s*<=/i.exec(blk.body);
      if (ctrlMatch) {
        const lineNum = lineNumberAt(masked, blk.bodyStart + ctrlMatch.index);
        findings.push({
          severity: 'warning',
          rule: 'control-reg-missing-reset',
          line: lineNum,
          snippet: (lines[lineNum - 1] || '').trim().slice(0, 100),
          message: `Line ${lineNum}: Control/state register "${ctrlMatch[1]}" has no reset branch in clocked block and no "// [复位豁免]" annotation (01-hdl.md §7).`,
        });
      }
    }
  }

  // 5. 模块级变量声明内联静态初值检查 (error, 对齐 01-hdl.md 红线 6 / G-C-03)
  //    典型四态仿真静默锁死反例: `dc_sum_t w_d0 = dc_sum_t'(i_s0);` 或 `logic [7:0] r_x = 8'd0;`
  //    缺少 `wire` 或 `assign` 时, IEEE 1800 §6.8 将其作为静态变量仅在 0 时刻求值一次。
  scanModuleVarStaticInits(masked, lines, blocks, findings);

  // 6. 单拍多级运行时信号级联乘法预警 (warning, 高频 DSP58 收敛防护)
  scanCascadedMultiplies(masked, lines, findings);

  return {
    ok: !findings.some((f) => f.severity === 'error'),
    filePath,
    findings,
  };
}

function blankSpan(chars, start, end) {
  for (let i = start; i < end && i < chars.length; i += 1) {
    if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
  }
}

function scanModuleVarStaticInits(masked, lines, clockedBlocks, findings) {
  const chars = masked.split('');
  // 收集本文件内 typedef 定义的类型名，连同 *_t 命名约定一起覆盖用户自定义类型
  const localTypedefs = new Set();
  for (const tm of masked.matchAll(/\btypedef\b[\s\S]*?\b([A-Za-z_][A-Za-z0-9_$]*)\s*;/g)) {
    localTypedefs.add(tm[1]);
  }
  // 遮蔽 function/task 体、时序块、always_comb/always_latch/initial 块与 module 端口头
  for (const re of [/\bfunction\b[\s\S]*?\bendfunction\b/g, /\btask\b[\s\S]*?\bendtask\b/g, /\btypedef\b[\s\S]*?;/g]) {
    for (const m of masked.matchAll(re)) blankSpan(chars, m.index, m.index + m[0].length);
  }
  for (const blk of clockedBlocks) blankSpan(chars, blk.headerStart, blk.endIdx);
  for (const m of masked.matchAll(/\b(?:always_comb|always_latch|always\s*@\s*\*|always\s*@\s*\(\s*\*\s*\)|initial)\b/g)) {
    const start = m.index;
    const after = masked.slice(m.index + m[0].length);
    const bm = /^\s*begin(?:\s*:\s*[A-Za-z_][A-Za-z0-9_$]*)?\b/.exec(after);
    if (bm) {
      let depth = 0;
      const tre = /\b(begin|end)\b/g;
      tre.lastIndex = m.index + m[0].length;
      let tok;
      let endIdx = masked.length;
      while ((tok = tre.exec(masked)) !== null) {
        if (tok[1] === 'begin') depth += 1;
        else if (--depth === 0) { endIdx = tre.lastIndex; break; }
      }
      blankSpan(chars, start, endIdx);
    } else {
      const semi = masked.indexOf(';', m.index + m[0].length);
      if (semi >= 0) blankSpan(chars, start, semi + 1);
    }
  }
  // 遮蔽 module 头部 (含 parameter port list 与 ANSI 端口列表直至首个 `;`)
  for (const m of masked.matchAll(/\bmodule\s+[A-Za-z_][A-Za-z0-9_$]*/g)) {
    let i = m.index + m[0].length;
    let pDepth = 0;
    while (i < chars.length) {
      if (chars[i] === '(') pDepth += 1;
      else if (chars[i] === ')' && pDepth > 0) pDepth -= 1;
      else if (chars[i] === ';' && pDepth === 0) { i += 1; break; }
      i += 1;
    }
    blankSpan(chars, m.index, i);
  }

  const cleaned = chars.join('');
  // 逐条扫描顶层 `;` 结尾的声明语句（跳过括号深度 > 0 的 for(...) 等内部 `;`）
  let stmtStart = 0;
  let depth = 0;
  const builtinVarTypes = new Set(['logic', 'reg', 'bit', 'byte', 'shortint', 'int', 'longint', 'integer']);
  const exemptStarters = new Set([
    'wire', 'tri', 'uwire', 'wand', 'wor', 'supply0', 'supply1',
    'assign', 'parameter', 'localparam', 'specparam', 'genvar', 'let',
    'defparam', 'alias', 'import', 'export', 'endmodule', 'endgenerate',
  ]);

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if ((ch === ')' || ch === ']' || ch === '}') && depth > 0) depth -= 1;
    else if (ch === ';' && depth === 0) {
      const rawStmt = cleaned.slice(stmtStart, i);
      let offsetInRaw = 0;
      // 剥离前导空白、generate/begin/end/else/for(...)/if(...) 与综合属性 (* ... *)
      let sub = rawStmt;
      let prev;
      do {
        prev = sub;
        sub = sub
          .replace(/^\s+/, '')
          .replace(/^\(\*[\s\S]*?\*\)\s*/, '')
          .replace(/^\b(?:generate|end|else)\b\s*/, '')
          .replace(/^\bbegin\b(?:\s*:\s*[A-Za-z_][A-Za-z0-9_$]*)?\s*/, '')
          .replace(/^\b(?:for|if)\s*\([^)]*\)\s*/, '')
          .replace(/^\b(?:var|automatic|static)\b\s+/, '');
      } while (sub !== prev);
      offsetInRaw = rawStmt.length - sub.length;

      const firstWordMatch = /^([A-Za-z_][A-Za-z0-9_$]*)\b/.exec(sub);
      if (firstWordMatch) {
        const kw = firstWordMatch[1];
        const isVarType = !exemptStarters.has(kw)
          && (builtinVarTypes.has(kw) || localTypedefs.has(kw) || /_t$/.test(kw));
        if (isVarType) {
          // 检查括号深度 0 处是否存在独立 `=`（非 == / != / <= / >=）
          let d = 0;
          let eqIdx = -1;
          for (let j = firstWordMatch[0].length; j < sub.length; j += 1) {
            const c = sub[j];
            if (c === '(' || c === '[' || c === '{') d += 1;
            else if ((c === ')' || c === ']' || c === '}') && d > 0) d -= 1;
            else if (c === '=' && d === 0) {
              const prevC = sub[j - 1] || '';
              const nextC = sub[j + 1] || '';
              if (!/[=!<>]/.test(prevC) && nextC !== '=') {
                eqIdx = j;
                break;
              }
            }
          }
          if (eqIdx >= 0) {
            const absPos = stmtStart + offsetInRaw + eqIdx;
            const lineNum = lineNumberAt(masked, absPos);
            const lhsPart = sub.slice(0, eqIdx).trim().split(',').pop().trim();
            const varName = (lhsPart.match(/([A-Za-z_][A-Za-z0-9_$]*)\s*$/) || [])[1] || kw;
            findings.push({
              severity: 'error',
              rule: 'sv-var-decl-static-init',
              line: lineNum,
              snippet: (lines[lineNum - 1] || '').trim().slice(0, 100),
              message: `Line ${lineNum}: Module-scope variable "${varName}" (${kw}) uses inline static initialization ("=") — in 4-state SystemVerilog this evaluates ONLY once at time 0 and violates G-C-03 (01-hdl.md §6). Use "wire ${kw} ${varName} = ...;" or separate "assign ${varName} = ...;" for combinational logic, or synchronous i_rst for registers.`,
            });
          }
        }
      }
      stmtStart = i + 1;
    }
  }
}

function scanCascadedMultiplies(masked, lines, findings) {
  const isConstToken = (tok) => /^(?:\d+|\d+'[bhdoBHDO][0-9a-fA-FxXzZ_]+|(?:P|LP|C|G)_[A-Za-z0-9_]+)$/i.test(
    String(tok || '').replace(/^\$(?:signed|unsigned)\b/i, '').replace(/[()[\]'\s]/g, ''),
  );
  const runtimeMulCount = (expr) => {
    const noPow = String(expr || '').replace(/\*\*/g, '  ');
    // 使用零宽断言避免 `i_a * i_b * i_c` 中间操作数 `i_b` 被前一次匹配消费
    const pairs = [...noPow.matchAll(/(?=([A-Za-z0-9_$')\]]+)\s*\*\s*(\$?(?:signed|unsigned)\s*\([^)]*\)|[A-Za-z0-9_$'(\[]+))/g)];
    return pairs.filter((mm) => !isConstToken(mm[1]) && !isConstToken(mm[2])).length;
  };

  // 第一遍：记录组合 assign / 阻塞赋值产生的未打拍乘法输出连线（如 `assign w_ab = i_a * i_b;`）
  const unclockedProductNets = new Set();
  for (const cm of masked.matchAll(/\b(?!(?:parameter|localparam|specparam|typedef|for)\b)([A-Za-z_][A-Za-z0-9_$]*)\s*(?:\[[^\]]*\])?\s*=(?!=)([^;{}]+);/g)) {
    const netName = cm[1];
    const rhs = cm[2];
    if (runtimeMulCount(rhs) >= 1) unclockedProductNets.add(netName);
  }

  // 第二遍：检查单条赋值内链式连乘 (a * b * c) 或乘上未打拍的组合乘积连线 (w_ab * c)
  const stmtRe = /\b(?!(?:parameter|localparam|specparam)\b)[^;{}]*?(?:<=|=)(?!=)([^;{}]+);/g;
  let m;
  while ((m = stmtRe.exec(masked)) !== null) {
    const prefix = m[0].slice(0, m[0].length - m[1].length - 1);
    if (/\b(?:parameter|localparam|specparam|typedef|for)\b/.test(prefix)) continue;
    const rhs = m[1];
    const noPow = rhs.replace(/\*\*/g, '  ');
    const mulCount = runtimeMulCount(noPow);
    if (mulCount === 0) continue;

    const hasInlineChain = mulCount >= 2
      && /(?:\b[A-Za-z_][A-Za-z0-9_$]*|\)|\])\s*\*\s*[^;+?:,{}]*?\*\s*(?:\b[A-Za-z_][A-Za-z0-9_$]*|\(|\$signed|\$unsigned)/.test(noPow);
    let chainedViaNet = false;
    if (!hasInlineChain && unclockedProductNets.size > 0) {
      for (const pm of noPow.matchAll(/(?=([A-Za-z0-9_$]+)\s*\*\s*([A-Za-z0-9_$]+))/g)) {
        if ((unclockedProductNets.has(pm[1]) && !isConstToken(pm[2]))
            || (unclockedProductNets.has(pm[2]) && !isConstToken(pm[1]))) {
          chainedViaNet = true;
          break;
        }
      }
    }

    if (hasInlineChain || chainedViaNet) {
      const rhsOffset = m.index + m[0].indexOf(m[1]);
      const lineNum = lineNumberAt(masked, rhsOffset);
      findings.push({
        severity: 'warning',
        rule: 'unguarded-dsp-cascade',
        line: lineNum,
        snippet: (lines[lineNum - 1] || '').trim().slice(0, 100),
        message: `Line ${lineNum}: Single-cycle chained runtime multiplication detected — unpipelined multi-DSP cascades typically exceed ~2.1–2.5 ns logic delay and fail >300 MHz timing closure. Register intermediate products across clock cycles.`,
      });
    }
  }
}

function scanTarget(targetPath) {
  const abs = path.resolve(targetPath);
  const stat = fs.statSync(abs);
  if (stat.isFile()) {
    return [scanContent(fs.readFileSync(abs, 'utf8'), abs)];
  }
  const reports = [];
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || ['work', '02_sim', 'sim', 'node_modules'].includes(entry.name)) continue;
    const child = path.join(abs, entry.name);
    if (entry.isDirectory()) reports.push(...scanTarget(child));
    else if (/\.(?:sv|v)$/i.test(entry.name) && !/(?:^tb_|_tb\.)/i.test(entry.name)) {
      reports.push(scanContent(fs.readFileSync(child, 'utf8'), child));
    }
  }
  return reports;
}

function main(argv = process.argv.slice(2)) {
  const isJson = argv.includes('--json');
  const targets = argv.filter((a) => !a.startsWith('--'));
  if (targets.length === 0) {
    console.error('Usage: node packs/fpga/engine/hdl-redline-scanner.cjs [--json] <file_or_dir...>');
    return 2;
  }
  const reports = targets.flatMap(scanTarget);
  const errors = reports.flatMap((r) => r.findings.filter((f) => f.severity === 'error'));
  const warnings = reports.flatMap((r) => r.findings.filter((f) => f.severity === 'warning'));
  const out = { ok: errors.length === 0, filesScanned: reports.length, errorCount: errors.length, warningCount: warnings.length, reports: reports.filter((r) => r.findings.length > 0) };
  if (isJson) console.log(JSON.stringify(out, null, 2));
  else {
    for (const r of out.reports) {
      for (const f of r.findings) console.log(`[${f.severity.toUpperCase()}] ${r.filePath}:${f.line} (${f.rule}) ${f.message}`);
    }
    console.log(out.ok ? `RESULT: PASS (${out.filesScanned} file(s), ${warnings.length} warning(s))` : `RESULT: FAIL (${errors.length} error(s))`);
  }
  return out.ok ? 0 : 1;
}

if (require.main === module) {
  try { process.exitCode = main(); }
  catch (err) {
    console.error(`[hdl-redline-scanner] ${err.message}`);
    process.exitCode = 2;
  }
}

module.exports = { scanContent, scanTarget, maskCommentsAndStrings, extractClockedBlocks };
