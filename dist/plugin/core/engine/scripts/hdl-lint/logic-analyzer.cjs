#!/usr/bin/env node
/**
 * engine/scripts/hdl-lint/logic-analyzer.cjs — RTL 逻辑级数/扇出静态分析
 *
 * 对 .sv/.v 文件做轻量级静态分析，估算:
 *   1. 组合逻辑级数 (Logic Level)
 *   2. 扇出计数 (Fan-out)
 *   3. 嵌套深度 (Nesting Depth)
 *
 * 不依赖综合工具，基于词法扫描。准确度足够拦截明显违规。
 *
 * 无项目配置时使用默认筛查阈值。实际时序由目标器件的原生报告签收。
 */

'use strict';

const fs = require('fs');
const path = require('node:path');
const { extractBalanced, splitTopLevel } = require('../../parsers/sv-codegraph.cjs');

const THRESHOLDS = {
  MAX_LOGIC_LEVEL: 8,
  MAX_FANOUT: 1000,
  MAX_NESTING: 4,
};

// ── 词法分析 ─────────────────────────────────────────────────────────────────

/**
 * 估算一个 always_comb 块内的组合逻辑级数。
 * 通过查看赋值右侧的链式操作符深度判断。
 */
function estimateLogicLevel(body) {
  let maxDepth = 0;
  const lines = body.split('\n');

  for (const line of lines) {
    const trimmed = line.trim();
    // 跳过注释和空行
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || !trimmed) continue;

    // 找赋值语句: a = b + c;
    if (/<=|=(?!=)/.test(trimmed) && !trimmed.startsWith('//')) {
      const rhs = trimmed.replace(/^.*?<=|=(?!=)/, '').trim().replace(/;.*$/, '');
      if (!rhs) continue;

      // 操作符链深度: a + b + c + d → 3 级
      const ops = rhs.match(/[+\-*/&|^%<>]=?/g);
      const opDepth = ops ? ops.length : 0;

      // 三目运算符链: a ? b : c ? d : e → 2 级
      const ternaryChain = (rhs.match(/\?/g) || []).length;

      // 函数调用嵌套: func1(func2(x)) → 2 级
      const callDepth = (rhs.match(/\(/g) || []).length;

      const lineDepth = Math.max(opDepth, ternaryChain, callDepth);
      if (lineDepth > maxDepth) maxDepth = lineDepth;
    }
  }

  return maxDepth;
}

function parseSvLiteral(tok) {
  const m = /^(?:\d+\s*)?'[sS]?([bBdDhHoO])([0-9a-fA-F_xXzZ]+)$/.exec(tok);
  if (m) {
    const digits = m[2].replace(/_/g, '');
    if (/[xXzZ]/.test(digits)) return NaN;
    const base = { b: 2, o: 8, d: 10, h: 16 }[m[1].toLowerCase()];
    const val = parseInt(digits, base);
    return Number.isSafeInteger(val) ? val : NaN;
  }
  if (/^\d[\d_]*$/.test(tok)) {
    const val = Number(tok.replace(/_/g, ''));
    return Number.isSafeInteger(val) ? val : NaN;
  }
  return NaN;
}

function evalConstExpr(expr, constants = new Map()) {
  const src = String(expr || '').trim();
  if (!src) return NaN;
  const tokens = [];
  const rx = /\s*(?:((?:\d+\s*)?'[sS]?[bBdDhHoO][0-9a-fA-F_xXzZ]+|\$clog2\b|<<<|>>>|<<|>>|==|!=|<=|>=|\*\*|[A-Za-z_$]\w*|\d[\d_]*|[()?:+\-*\/%&|^~!])|(\S))/gy;
  let match;
  while ((match = rx.exec(src)) !== null) {
    if (match[2]) return NaN;
    tokens.push(match[1]);
  }
  if (tokens.length === 0) return NaN;
  let pos = 0;

  function parseTernary() {
    const cond = parseBitOr();
    if (!Number.isSafeInteger(cond)) return NaN;
    if (tokens[pos] !== '?') return cond;
    pos++;
    const t = parseTernary();
    if (tokens[pos] !== ':') return NaN;
    pos++;
    const f = parseTernary();
    if (!Number.isSafeInteger(t) || !Number.isSafeInteger(f)) return NaN;
    return cond ? t : f;
  }
  function parseBitOr() {
    let left = parseBitXor();
    while (tokens[pos] === '|') {
      pos++;
      const right = parseBitXor();
      if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return NaN;
      left = Number(BigInt(left) | BigInt(right));
      if (!Number.isSafeInteger(left)) return NaN;
    }
    return left;
  }
  function parseBitXor() {
    let left = parseBitAnd();
    while (tokens[pos] === '^') {
      pos++;
      const right = parseBitAnd();
      if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return NaN;
      left = Number(BigInt(left) ^ BigInt(right));
      if (!Number.isSafeInteger(left)) return NaN;
    }
    return left;
  }
  function parseBitAnd() {
    let left = parseEq();
    while (tokens[pos] === '&') {
      pos++;
      const right = parseEq();
      if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return NaN;
      left = Number(BigInt(left) & BigInt(right));
      if (!Number.isSafeInteger(left)) return NaN;
    }
    return left;
  }
  function parseEq() {
    let left = parseRel();
    while (tokens[pos] === '==' || tokens[pos] === '!=') {
      const op = tokens[pos++];
      const right = parseRel();
      if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return NaN;
      left = (op === '==' ? left === right : left !== right) ? 1 : 0;
    }
    return left;
  }
  function parseRel() {
    let left = parseShift();
    while (['<', '<=', '>', '>='].includes(tokens[pos])) {
      const op = tokens[pos++];
      const right = parseShift();
      if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return NaN;
      if (op === '<') left = left < right ? 1 : 0;
      else if (op === '<=') left = left <= right ? 1 : 0;
      else if (op === '>') left = left > right ? 1 : 0;
      else left = left >= right ? 1 : 0;
    }
    return left;
  }
  function parseShift() {
    let left = parseAdd();
    while (['<<', '>>', '<<<', '>>>'].includes(tokens[pos])) {
      const op = tokens[pos++];
      const right = parseAdd();
      if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right) || right < 0 || right > 53) return NaN;
      const b = (op === '<<' || op === '<<<')
        ? (BigInt(left) << BigInt(right))
        : (op === '>>' && left < 0 ? BigInt.asUintN(32, BigInt(left)) >> BigInt(right) : (BigInt(left) >> BigInt(right)));
      left = Number(b);
      if (!Number.isSafeInteger(left)) return NaN;
    }
    return left;
  }
  function parseAdd() {
    let left = parseMul();
    while (tokens[pos] === '+' || tokens[pos] === '-') {
      const op = tokens[pos++];
      const right = parseMul();
      if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return NaN;
      left = op === '+' ? left + right : left - right;
      if (!Number.isSafeInteger(left)) return NaN;
    }
    return left;
  }
  function parseMul() {
    let left = parsePow();
    while (tokens[pos] === '*' || tokens[pos] === '/' || tokens[pos] === '%') {
      const op = tokens[pos++];
      const right = parsePow();
      if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return NaN;
      if (op === '*') left = left * right;
      else {
        if (right === 0) return NaN;
        left = op === '/' ? Math.trunc(left / right) : (left % right);
      }
      if (!Number.isSafeInteger(left)) return NaN;
    }
    return left;
  }
  function parsePow() {
    const left = parseUnary();
    if (tokens[pos] === '**') {
      pos++;
      const right = parsePow();
      if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right) || right < 0 || right > 53) return NaN;
      const val = Math.pow(left, right);
      return Number.isSafeInteger(val) ? val : NaN;
    }
    return left;
  }
  function parseUnary() {
    if (tokens[pos] === '+') { pos++; return parseUnary(); }
    if (tokens[pos] === '-') { pos++; const v = parseUnary(); return Number.isSafeInteger(v) ? -v : NaN; }
    if (tokens[pos] === '!') { pos++; const v = parseUnary(); return Number.isSafeInteger(v) ? (v ? 0 : 1) : NaN; }
    if (tokens[pos] === '~') { pos++; const v = parseUnary(); return Number.isSafeInteger(v) ? (~v) : NaN; }
    return parsePrimary();
  }
  function parsePrimary() {
    const tok = tokens[pos];
    if (tok === undefined) return NaN;
    if (tok === '(') {
      pos++;
      const v = parseTernary();
      if (tokens[pos] !== ')') return NaN;
      pos++;
      return v;
    }
    if (tok === '$clog2' && tokens[pos + 1] === '(') {
      pos += 2;
      const v = parseTernary();
      if (tokens[pos] !== ')' || !Number.isSafeInteger(v) || v < 0) return NaN;
      pos++;
      let k = 0, p = 1;
      while (p < v) { p *= 2; k++; }
      return k;
    }
    const lit = parseSvLiteral(tok);
    if (Number.isSafeInteger(lit)) { pos++; return lit; }
    if (/^[A-Za-z_$]\w*$/.test(tok)) {
      pos++;
      return constants.has(tok) ? constants.get(tok) : NaN;
    }
    return NaN;
  }

  const result = parseTernary();
  return pos === tokens.length && Number.isSafeInteger(result) ? result : NaN;
}

function extractConstants(source, seed = null) {
  const constants = new Map(seed ?? []);
  const toks = String(source || '').match(/(?:\d+\s*)?'[sS]?[bBdDhHoO][0-9a-fA-F_xXzZ]+|\$clog2\b|<<<|>>>|<<|>>|==|!=|<=|>=|\*\*|[A-Za-z_$]\w*|\d[\d_]*|[^\s]/g) || [];
  const decls = [];
  let pDepth = 0, bDepth = 0, cDepth = 0;
  let i = 0;
  while (i < toks.length) {
    const tok = toks[i];
    if (tok === '(') { pDepth++; i++; continue; }
    if (tok === ')') { pDepth = Math.max(0, pDepth - 1); i++; continue; }
    if (tok === '[') { bDepth++; i++; continue; }
    if (tok === ']') { bDepth = Math.max(0, bDepth - 1); i++; continue; }
    if (tok === '{') { cDepth++; i++; continue; }
    if (tok === '}') { cDepth = Math.max(0, cDepth - 1); i++; continue; }
    if ((tok === 'localparam' || tok === 'parameter') && bDepth === 0 && cDepth === 0) {
      const baseParen = pDepth;
      i++;
      while (i < toks.length) {
        if (toks[i] === 'parameter' || toks[i] === 'localparam') i++;
        let name = null;
        let sawEq = false;
        while (i < toks.length) {
          const t = toks[i];
          if (t === ';' && pDepth === baseParen && bDepth === 0 && cDepth === 0) break;
          if (t === ')' && pDepth <= baseParen && bDepth === 0 && cDepth === 0) break;
          if (t === '[') { bDepth++; i++; continue; }
          if (t === ']') { bDepth = Math.max(0, bDepth - 1); i++; continue; }
          if (t === '(') { pDepth++; i++; continue; }
          if (t === ')') { pDepth = Math.max(0, pDepth - 1); i++; continue; }
          if (t === '=' && pDepth === baseParen && bDepth === 0 && cDepth === 0) { sawEq = true; i++; break; }
          if (/^[A-Za-z_$]\w*$/.test(t) && bDepth === 0 && pDepth === baseParen) name = t;
          i++;
        }
        if (!sawEq || !name) {
          while (i < toks.length && !(pDepth === baseParen && bDepth === 0 && cDepth === 0 && (toks[i] === ';' || toks[i] === ')'))) {
            if (toks[i] === '(') pDepth++;
            else if (toks[i] === ')') pDepth = Math.max(0, pDepth - 1);
            else if (toks[i] === '[') bDepth++;
            else if (toks[i] === ']') bDepth = Math.max(0, bDepth - 1);
            i++;
          }
          if (toks[i] === ';') i++;
          else if (toks[i] === ')' && baseParen > 0) { pDepth = Math.max(0, pDepth - 1); i++; }
          break;
        }
        const rhs = [];
        while (i < toks.length) {
          const t = toks[i];
          if (pDepth === baseParen && bDepth === 0 && cDepth === 0 && (t === ',' || t === ';' || t === ')')) break;
          if (t === '(') pDepth++;
          else if (t === ')') pDepth = Math.max(0, pDepth - 1);
          else if (t === '[') bDepth++;
          else if (t === ']') bDepth = Math.max(0, bDepth - 1);
          else if (t === '{') cDepth++;
          else if (t === '}') cDepth = Math.max(0, cDepth - 1);
          rhs.push(t);
          i++;
        }
        if (rhs.length) decls.push([name, rhs.join(' ')]);
        if (toks[i] === ',') { i++; continue; }
        if (toks[i] === ';') { i++; break; }
        if (toks[i] === ')' && pDepth <= baseParen) {
          if (baseParen > 0) pDepth = Math.max(0, pDepth - 1);
          i++;
          break;
        }
        break;
      }
      continue;
    }
    i++;
  }
  for (let pass = 0; pass < 16; pass++) {
    let changed = false;
    for (const [name, rhs] of decls) {
      if (constants.has(name)) continue;
      const val = evalConstExpr(rhs, constants);
      if (Number.isSafeInteger(val)) {
        constants.set(name, val);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return constants;
}

function evalBound(expr, constants) {
  return evalConstExpr(expr, constants);
}

function findMatching(tokens, start, openTok, closeTok) {
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    if (tokens[i] === openTok) depth++;
    else if (tokens[i] === closeTok) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

function parseForHeader(headerTokens, constants) {
  const parts = [[]];
  let pDepth = 0, bDepth = 0;
  for (const tok of headerTokens) {
    if (tok === '(') pDepth++;
    else if (tok === ')') pDepth = Math.max(0, pDepth - 1);
    else if (tok === '[') bDepth++;
    else if (tok === ']') bDepth = Math.max(0, bDepth - 1);
    if (tok === ';' && pDepth === 0 && bDepth === 0) parts.push([]);
    else parts[parts.length - 1].push(tok);
  }
  if (parts.length !== 3) return null;
  let initTokens = parts[0];
  if (['genvar', 'int', 'integer'].includes(initTokens[0])) initTokens = initTokens.slice(1);
  if (initTokens.length < 3 || !/^[A-Za-z_$]\w*$/.test(initTokens[0]) || initTokens[1] !== '=') return null;
  const varName = initTokens[0];
  const initVal = evalBound(initTokens.slice(2).join(' '), constants);
  if (!Number.isSafeInteger(initVal)) return null;

  const cond = parts[1];
  let cmp = null, limVal = NaN;
  const opIdx = cond.findIndex(t => ['<', '<=', '>', '>=', '!='].includes(t));
  if (opIdx === 1 && cond[0] === varName) {
    cmp = cond[1];
    limVal = evalBound(cond.slice(2).join(' '), constants);
  } else if (opIdx === cond.length - 2 && cond[cond.length - 1] === varName && cond[opIdx] !== '!=') {
    const flip = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
    cmp = flip[cond[opIdx]];
    limVal = evalBound(cond.slice(0, opIdx).join(' '), constants);
  }
  if (!cmp || !Number.isSafeInteger(limVal)) return null;

  const step = parts[2];
  let delta = NaN;
  if (step.length === 2 && ((step[0] === varName && step[1] === '++') || (step[0] === '++' && step[1] === varName))) delta = 1;
  else if (step.length === 2 && ((step[0] === varName && step[1] === '--') || (step[0] === '--' && step[1] === varName))) delta = -1;
  else if (step.length >= 3 && step[0] === varName && step[1] === '+=') delta = evalBound(step.slice(2).join(' '), constants);
  else if (step.length >= 3 && step[0] === varName && step[1] === '-=') delta = -evalBound(step.slice(2).join(' '), constants);
  else if (step.length >= 5 && step[0] === varName && step[1] === '=' && step[2] === varName && (step[3] === '+' || step[3] === '-')) {
    const mag = evalBound(step.slice(4).join(' '), constants);
    delta = step[3] === '-' ? -mag : mag;
  }
  if (!Number.isSafeInteger(delta) || delta === 0) return null;

  let tripCount = 0;
  if (delta > 0 && (cmp === '<' || cmp === '<=')) {
    const span = limVal - initVal + (cmp === '<=' ? 1 : 0);
    tripCount = span > 0 ? Math.ceil(span / delta) : 0;
  } else if (delta < 0 && (cmp === '>' || cmp === '>=')) {
    const span = initVal - limVal + (cmp === '>=' ? 1 : 0);
    tripCount = span > 0 ? Math.ceil(span / (-delta)) : 0;
  } else if (cmp === '!=') {
    const diff = limVal - initVal;
    if (diff !== 0 && ((delta > 0 && diff > 0) || (delta < 0 && diff < 0)) && diff % delta === 0) {
      tripCount = Math.abs(diff / delta);
    }
  }
  return tripCount > 0 && Number.isSafeInteger(tripCount) ? { varName, tripCount } : null;
}

/**
 * 数据按引用计数，控制条件按受控目标位数估算。循环与复制只乘广播次数。
 */
function analyzeFanout(content, packages = '', context = {}) {
  const names = new Set();
  const strip = s => String(s || '').replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"/g, ' ');
  const source = strip(content);
  const constants = context.constants ?? extractConstants(strip(packages) + '\n' + source);
  const declaration = /\b(?:input|output|inout|wire|reg|logic|bit)\b\s*(?:(?:wire|logic|reg|bit|signed|unsigned)\b\s*)*(?:\[[^\]]+\]\s*)*([A-Za-z_$][\w$]*(?:\s*\[[^\]]+\])*(?:\s*,\s*(?!(?:input|output|inout|wire|reg|logic|bit)\b)[A-Za-z_$][\w$]*(?:\s*\[[^\]]+\])*)*)(\s*=)?/g;
  const types = context.widths ? context : productTypes(packages + '\n' + source, constants);
  // A typedef name is not a load. Expose its signal declarations to the same
  // control scanner as built-in types, keeping dimensions in the type table.
  let declarations = source.replace(/\btypedef\b[^;]*;/g, ' ');
  for (const alias of types.aliases.keys()) {
    const escaped = alias.replaceAll('$', () => '\\$');
    declarations = declarations.replace(new RegExp('\\b(?:\\w+::)?' + escaped + '(?=\\s|\\[)', 'g'), 'logic');
  }
  const body = declarations.replace(declaration, (_, list, initializer) => {
    for (const item of list.split(',')) names.add(item.replace(/\[[\s\S]*$/, '').trim());
    // Preserve the destination of a net declaration assignment.
    if (initializer) return ' '+list.split(',').pop()+'=';
    return ' ';
  });
  const cleaned = body.replace(/\.\w+(?=\s*\()/g, ' ');
  const tokens = cleaned.match(/\*\*|<<<|>>>|<<|>>|<=|>=|==|!=|&&|\|\||\+\+|--|\+=|-=|(?:\d+\s*)?'[sS]?[bBdDhHoO][0-9a-fA-F_xXzZ]+|[A-Za-z_$]\w*|\d[\d_]*|[^\s]/g) || [];
  const counts = new Map();
  const loopStack = [];
  const controls = [];
  let capturing = null;
  let muxWeights = null;
  const unresolvedWidths = new Set();
  const hasMux = tokens.includes('?');
  function width(start, end) {
    if (end === start + 1) return types.widths.get(tokens[start]);
    return inspectProducts(tokens.slice(start,end),types.widths,constants,types.shapes).width;
  }
  const unresolvedLoops = [];
  let sawSignal = 0;
  let idx = 0;

  function skipEventControl() {
    if (tokens[idx] !== '@') return false;
    idx++;
    if (tokens[idx] === '(') idx = findMatching(tokens, idx, '(', ')') + 1;
    else if (idx < tokens.length) idx++;
    return true;
  }

  function skipBlockLabel() {
    if (tokens[idx] === ':' && idx + 1 < tokens.length && /^[A-Za-z_$]/.test(tokens[idx + 1])) idx += 2;
  }

  function countIdent(name, posAfterIdent) {
    if (!names.has(name) || loopStack.some(l => l.varName === name)) return posAfterIdent;
    sawSignal++;
    const indexIds = new Set();
    let scan = posAfterIdent;
    while (tokens[scan] === '[') {
      const endB = findMatching(tokens, scan, '[', ']');
      for (let k = scan + 1; k < endB; k++) {
        if (/^[A-Za-z_$]/.test(tokens[k])) {
          indexIds.add(tokens[k]);
          if (names.has(tokens[k]) && !loopStack.some(l => l.varName === tokens[k])) {
            sawSignal++;
            counts.set(tokens[k], (counts.get(tokens[k]) ?? 0) + 1);
          }
        }
      }
      scan = endB + 1;
    }
    let mult = 1;
    for (const loop of loopStack) {
      if (!loop.varName || !indexIds.has(loop.varName)) mult *= loop.tripCount;
    }
    // Independent bits of an enable bus do not drive each other's loads.
    const key = scan === posAfterIdent ? name : name + tokens.slice(posAfterIdent,scan).join('');
    if (capturing) capturing.set(key,{mult,targets:new Map()});
    else counts.set(key, (counts.get(key) ?? 0) + mult * (muxWeights?.get(posAfterIdent-1) ?? 1));
    return scan;
  }

  // Bound each select by both the written slice and its own expression. A
  // narrow mux inside a wide concatenation controls only its own result.
  function muxSelectors(start, bits) {
    const weights = new Map();
    const frames = [{start, pending:[]}];
    function finish(frame, end) {
      for (const [first, question] of frame.pending) {
        const loads = Math.min(bits,width(question+1,end) ?? bits);
        for (let k=first;k<question;k++) if (names.has(tokens[k])) weights.set(k,loads);
      }
      frame.pending.length = 0;
    }
    for (let p=start;p<tokens.length;p++) {
      const tok=tokens[p], frame=frames.at(-1);
      if (tok===';') { finish(frame,p); break; }
      if (['(','[','{'].includes(tok)) frames.push({start:p+1,pending:[]});
      else if ([')',']','}'].includes(tok)) {
        finish(frame,p);
        if (frames.length>1) frames.pop();
      } else if (tok===',') { finish(frame,p); frame.start=p+1; }
      else if (tok==='?') { frame.pending.push([frame.start,p]); frame.start=p+1; }
      else if (tok===':') frame.start=p+1;
    }
    return weights;
  }

  function accountAssignment(start, rhs) {
    if (!controls.length && !hasMux) return;
    let p=rhs;
    while (hasMux && p<tokens.length && tokens[p]!==';' && tokens[p]!=='?') p++;
    const selects = tokens[p]==='?';
    if (!controls.length && !selects) return;
    const target = tokens.slice(start,rhs-1).join('');
    const bits = width(start,rhs-1);
    if (bits === undefined) {
      if (selects || controls.some(control => control.refs.size)) unresolvedWidths.add(target);
      return;
    }
    if (controls.length) {
      for (const {refs,depth} of controls) {
        let loads=bits;
        for (let k=depth;k<loopStack.length;k++) loads*=loopStack[k].tripCount;
        for (const {targets} of refs.values()) {
          // Alternative branches writing the same destination share its loads.
          targets.set(target,Math.max(targets.get(target) ?? 0,loads));
        }
      }
    }
    if (selects && bits>1) muxWeights=muxSelectors(rhs,bits);
  }

  function beginControl() {
    capturing=new Map();
    scanParenExpr();
    controls.push({refs:capturing,depth:loopStack.length});
    capturing=null;
  }

  function endControl() {
    for (const [key,{mult,targets}] of controls.pop().refs) {
      let loads=0;
      for (const n of targets.values()) loads+=n;
      counts.set(key,(counts.get(key) ?? 0)+mult*Math.max(1,loads));
    }
  }

  function scanTokenSpan(startPos, endPos) {
    let p = startPos;
    while (p < endPos) {
      if (tokens[p] === '{') p = scanBraceFanout(p);
      else if (/^[A-Za-z_$]/.test(tokens[p])) p = countIdent(tokens[p], p + 1);
      else p++;
    }
  }

  function scanBraceFanout(startPos) {
    const endC = findMatching(tokens, startPos, '{', '}');
    let firstComma = -1, d = 0, innerBrace = -1;
    for (let k = startPos + 1; k < endC; k++) {
      const t = tokens[k];
      if (t === '{' && d === 0 && firstComma < 0 && innerBrace < 0) innerBrace = k;
      if (t === '(' || t === '[' || t === '{') d++;
      else if (t === ')' || t === ']' || t === '}') d = Math.max(0, d - 1);
      else if (t === ',' && d === 0 && firstComma < 0) firstComma = k;
    }
    if (firstComma < 0 && innerBrace > startPos + 1 && findMatching(tokens, innerBrace, '{', '}') === endC - 1) {
      const repExpr = tokens.slice(startPos + 1, innerBrace).join(' ');
      const repCount = evalConstExpr(repExpr, constants);
      scanTokenSpan(startPos + 1, innerBrace);
      if (Number.isSafeInteger(repCount) && repCount > 1) {
        loopStack.push({ varName: null, tripCount: repCount });
        scanTokenSpan(innerBrace + 1, endC - 1);
        loopStack.pop();
      } else {
        const beforeSig = sawSignal;
        scanTokenSpan(innerBrace + 1, endC - 1);
        if (!Number.isSafeInteger(repCount) && sawSignal > beforeSig) unresolvedLoops.push('replication ' + repExpr);
      }
      return endC + 1;
    }
    scanTokenSpan(startPos + 1, endC);
    return endC + 1;
  }

  function isLhsAssignment(pos) {
    if (tokens[pos] === '{') {
      const op = findMatching(tokens,pos,'{','}')+1;
      return ['=','<='].includes(tokens[op]) ? op+1 : -1;
    }
    if (!/^[A-Za-z_$]/.test(tokens[pos] || '')) return -1;
    let p = pos + 1;
    while (tokens[p] === '[') p = findMatching(tokens, p, '[', ']') + 1;
    if (tokens[p] === '=' || tokens[p] === '<=') return p + 1;
    return -1;
  }

  function scanSimpleStatement(stopTokens) {
    muxWeights=null;
    if (tokens[idx] === 'assign') idx++;
    const lhsNext = isLhsAssignment(idx);
    if (lhsNext > 0) { accountAssignment(idx,lhsNext); idx = lhsNext; }
    while (idx < tokens.length && !stopTokens.includes(tokens[idx])) {
      const tok = tokens[idx];
      if (tok === ';') { idx++; return; }
      if (tok === '@') { skipEventControl(); continue; }
      if (tok === ':' && lhsNext < 0) {
        // After a case item prefix (`val:` or `default:`), re-check statement LHS.
        idx++;
        const afterColonLhs = isLhsAssignment(idx);
        if (afterColonLhs > 0) idx = afterColonLhs;
        continue;
      }
      if (tok === '{') {
        idx = scanBraceFanout(idx);
      } else if (/^[A-Za-z_$]/.test(tok)) {
        idx = countIdent(tok, idx + 1);
      } else {
        idx++;
      }
    }
    if (tokens[idx] === ';') idx++;
  }

  function scanParenExpr() {
    if (tokens[idx] !== '(') return;
    const endP = findMatching(tokens, idx, '(', ')');
    let p = idx + 1;
    while (p < endP) {
      if (tokens[p] === '{') p = scanBraceFanout(p);
      else if (/^[A-Za-z_$]/.test(tokens[p])) p = countIdent(tokens[p], p + 1);
      else p++;
    }
    idx = endP + 1;
  }

  function scanStatement() {
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok === ';') { idx++; return; }
      if (tok === '@') { skipEventControl(); continue; }
      if (['always_ff', 'always_comb', 'always', 'unique', 'unique0', 'priority', 'generate'].includes(tok)) {
        idx++;
        continue;
      }
      if (tok === 'begin' || tok === 'fork') {
        const endTok = tok === 'begin' ? 'end' : 'join';
        idx++;
        skipBlockLabel();
        while (idx < tokens.length && tokens[idx] !== endTok && !['join_any', 'join_none', 'endmodule'].includes(tokens[idx])) {
          const before = idx;
          scanStatement();
          if (idx === before) break;
        }
        if (tokens[idx] === endTok || ['join_any', 'join_none'].includes(tokens[idx])) {
          idx++;
          skipBlockLabel();
        }
        return;
      }
      if (tok === 'for' && tokens[idx + 1] === '(') {
        const endP = findMatching(tokens, idx + 1, '(', ')');
        const headerTokens = tokens.slice(idx + 2, endP);
        const loop = parseForHeader(headerTokens, constants);
        idx = endP + 1;
        const beforeSignals = sawSignal;
        if (loop) loopStack.push(loop);
        scanStatement();
        if (loop) loopStack.pop();
        else if (sawSignal > beforeSignals) unresolvedLoops.push(headerTokens.join(' '));
        return;
      }
      if (tok === 'if') {
        idx++;
        beginControl();
        scanStatement();
        if (tokens[idx] === 'else') { idx++; scanStatement(); }
        endControl();
        return;
      }
      if (['case', 'casez', 'casex', 'randcase'].includes(tok)) {
        idx++;
        beginControl();
        while (idx < tokens.length && tokens[idx] !== 'endcase' && tokens[idx] !== 'endmodule') {
          const before = idx;
          // Advance past case branch expression up to `:` before scanning controlled statement.
          let pDepth = 0;
          let armStart = idx;
          while (armStart < tokens.length && !['endcase', 'endmodule', ';', 'begin', 'for', 'if', 'case', 'end'].includes(tokens[armStart])) {
            if (tokens[armStart] === '(') pDepth++;
            else if (tokens[armStart] === ')') pDepth = Math.max(0, pDepth - 1);
            else if (tokens[armStart] === ':' && pDepth === 0) { armStart++; break; }
            armStart++;
          }
          if (armStart > idx && tokens[armStart - 1] === ':') {
            while (idx < armStart - 1) {
              if (/^[A-Za-z_$]/.test(tokens[idx])) idx = countIdent(tokens[idx], idx + 1);
              else idx++;
            }
            if (tokens[idx] === ':') idx++;
          }
          scanStatement();
          if (idx === before) idx++;
        }
        if (tokens[idx] === 'endcase') idx++;
        endControl();
        return;
      }
      if (['end', 'endcase', 'endgenerate', 'endmodule'].includes(tok)) return;
      scanSimpleStatement(['end', 'endcase', 'endgenerate', 'endmodule']);
      return;
    }
  }

  while (idx < tokens.length) {
    if (['end', 'endcase', 'endgenerate', 'endmodule'].includes(tokens[idx])) { idx++; continue; }
    const before = idx;
    scanStatement();
    if (idx === before) idx++;
  }
  return { counts, unresolvedLoops, unresolvedWidths };
}

function estimateFanout(content, packages = '') {
  return analyzeFanout(content, packages).counts;
}


// Count control statements. A begin/end groups statements and does not add
// a decision level. Consume each controlled body so sibling enables and the
// nearest dangling else have the same meaning on one line or several.
function proceduralBlocks(content) {
  const source = content.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"/g,' ');
  const matches = Array.from(source.matchAll(/\\\S+|[$\w]+|[^\s]/g));
  const tokens = matches.map(m=>m[0]);
  const alwaysCombs = [];
  const control = new Set(['if','for','foreach','while','repeat','forever','case','casez','casex','randcase','do']);
  const qualifiers = new Set(['unique','unique0','priority']);
  let index = 0, peak = 0;
  function parentheses() {
    if (tokens[index] !== '(') return;
    let open = 0;
    do {
      const token = tokens[index++];
      if (token === '(') open++;
      if (token === ')') open--;
    } while (open && index < tokens.length);
  }
  function label() {
    if (tokens[index] === ':') index += 2;
  }
  function scan(depth, endings) {
    while (index < tokens.length && !endings.includes(tokens[index])) {
      const token = tokens[index];
      let header = token === 'always_comb' ? 1 : 0;
      if (token === 'always' && tokens[index+1] === '@') {
        if (tokens[index+2] === '*') header=3;
        else if (tokens[index+2] === '(' && tokens[index+3] === '*' && tokens[index+4] === ')') header=5;
      }
      if (header) {
        index += header;
        const start = matches[index]?.index ?? source.length;
        body(depth);
        alwaysCombs.push(source.slice(start,matches[index]?.index ?? source.length));
      } else if (control.has(token) || token === 'begin' || token === 'fork') body(depth);
      else index++;
    }
    if (index < tokens.length) index++;
  }
  function body(depth) {
    while (qualifiers.has(tokens[index])) index++;
    const token = tokens[index++];
    if (token === 'begin' || token === 'fork') {
      label();
      scan(depth,token === 'begin' ? ['end'] : ['join','join_any','join_none']);
      label();
    } else if (control.has(token)) {
      peak = Math.max(peak,depth+1);
      parentheses();
      if (['case','casez','casex','randcase'].includes(token)) {
        scan(depth+1,['endcase']);
      } else {
        body(depth+1);
        if (token === 'if' && tokens[index] === 'else') { index++; body(depth+1); }
        if (token === 'do' && tokens[index] === 'while') {
          index++; parentheses();
          if (tokens[index] === ';') index++;
        }
      }
    } else if (token === '@' || token === '#') {
      if (tokens[index] === '(') parentheses(); else index++;
      body(depth);
    } else if (tokens[index] === ':' && /^[A-Za-z_$]/.test(token)) {
      index++;
      body(depth);
    } else if (token !== ';') {
      while (index < tokens.length && tokens[index] !== ';') {
        if (tokens[index] === '(') parentheses(); else index++;
      }
      if (tokens[index] === ';') index++;
    }
  }
  scan(0,[]);
  return {maxNesting:peak,alwaysCombs};
}

// ── main ─────────────────────────────────────────────────────────────────────

// Structural estimate only. A nonblocking assignment ends a combinational
// chain. Keep alternative drivers separate and take their maximum depth.
// Width is a screening input. A partial-product reduction and a final carry
// network grow with operand size. Only a target timing report measures delay.
function packedWidth(dimensions) {
  const bits = dimensions.reduce((total, size) => total * size, 1);
  return Number.isSafeInteger(bits) && bits > 0 ? bits : undefined;
}

function productTypes(source, constants = extractConstants(source)) {
  const widths = new Map();
  const shapes = new Map();
  const aliases = new Map();
  // Enum literals do not change the storage width of their declared base.
  // An enum with no explicit base uses a 32-bit int.
  source = source.replace(/\btypedef\s+enum\s*([^;{}]*)\{[^;{}]*\}/g,
    (_, base) => 'typedef ' + (base.trim() || 'logic [31:0]') + ' ');
  const ranges = String.raw`(?:\s*\[[^\]]+\])*`;
  const identifier = String.raw`[A-Za-z_$][\w$]*`;
  const qualifiers = String.raw`(?:input|output|inout|wire|reg|logic|bit|signed|unsigned)`;
  const item = identifier + ranges;
  const list = '(' + item + '(?:\\s*,\\s*(?!' + qualifiers + '\\b)' + item + ')*)';
  function dimensions(text) {
    return Array.from(text.matchAll(/\[([^\]]+)\]/g), ([, range]) => {
      const bounds = range.split(':');
      if (bounds.length !== 2) return undefined;
      const size = 1 + Math.abs(evalBound(bounds[0], constants) - evalBound(bounds[1], constants));
      return Number.isSafeInteger(size) ? size : undefined;
    });
  }
  function record(names, packed) {
    for (const item of names.split(',')) {
      const name = item.split('[', 1)[0].trim();
      const unpacked = (item.match(/\[/g) || []).length;
      widths.set(name, packedWidth(packed));
      shapes.set(name, {packed, unpacked});
    }
  }
  // Keep even unresolved dimensions. Selecting a row can still leave a
  // precisely known inner width when the number of rows is tool-dependent.
  const builtin = new RegExp('\\b' + qualifiers + '\\b\\s*(?:' + qualifiers + '\\b\\s*)*(' + ranges + ')\\s*' + list, 'g');
  for (const [, bounds, names] of source.matchAll(builtin)) record(names, dimensions(bounds));
  const typedef = new RegExp('\\btypedef\\s+(' + identifier + ')\\b(?:\\s+(?:signed|unsigned)\\b)?(' + ranges + ')\\s*(' + identifier + ')\\s*;', 'g');
  const builtinShapes = new Map([['logic',[]],['bit',[]],['reg',[]],['int',[32]],['integer',[32]],
    ['byte',[8]],['shortint',[16]],['longint',[64]],['time',[64]]]);
  for (const [, base, bounds, alias] of source.matchAll(typedef)) {
    const inherited = aliases.get(base) ?? builtinShapes.get(base);
    if (!inherited) continue;
    aliases.set(alias, [...dimensions(bounds), ...inherited]);
  }
  for (const [alias, packed] of aliases) {
    record(alias, packed);
    const escaped = alias.replaceAll('$', () => '\\$');
    const uses = new RegExp('\\b' + escaped + '(?=\\s|\\[)(' + ranges + ')\\s*' + list, 'g');
    for (const [, bounds, names] of source.matchAll(uses)) record(names, [...dimensions(bounds), ...packed]);
  }
  return { widths, shapes, aliases };
}

function inspectProducts(expr, widths, constants = new Map(), shapes = new Map()) {
  let worst = null;
  let unresolved = false;
  function note(a, aConst, b, bConst) {
    if (Number.isSafeInteger(a) && Number.isSafeInteger(b)) {
      if (Math.min(a, b) < 2) return;
      const score = Math.ceil(Math.log2(Math.min(a, b))) + Math.ceil(Math.log2(a + b));
      if (!worst || score > worst.score) worst = { a, b, score };
      return;
    }
    if (!aConst && !bConst) unresolved = true;
  }

  const tokens = Array.isArray(expr) ? expr : String(expr || '').match(/(?:\d+\s*)?'[sS]?[bBdDhHoO][0-9a-fA-F_xXzZ]+|[A-Za-z_$]\w*|\d[\d_]*|[()\[\]*':+\-?,~^{}]/g) || [];
  let idx = 0;

  function parseSliceWidth() {
    if (tokens[idx] !== '[') return null;
    const endB = findMatching(tokens, idx, '[', ']');
    const slice = tokens.slice(idx + 1, endB);
    idx = endB + 1;
    const colon = slice.indexOf(':');
    if (colon < 0) return 1;
    const leftTxt = slice.slice(0, colon).join(' ');
    const rightTxt = slice.slice(colon + 1).join(' ');
    if (leftTxt.endsWith('+') || leftTxt.endsWith('-')) {
      const partW = evalBound(rightTxt, constants);
      return Number.isSafeInteger(partW) && partW > 0 ? partW : undefined;
    }
    const hi = evalBound(leftTxt, constants);
    const lo = evalBound(rightTxt, constants);
    return Number.isSafeInteger(hi) && Number.isSafeInteger(lo) ? 1 + Math.abs(hi - lo) : undefined;
  }

  function scanConcat(endC) {
    // Handles both `{a, b}` and `{N{a}}`
    const firstComma = (() => {
      let d = 0;
      for (let i = idx; i < endC; i++) {
        if (tokens[i] === '(' || tokens[i] === '[' || tokens[i] === '{') d++;
        else if (tokens[i] === ')' || tokens[i] === ']' || tokens[i] === '}') d = Math.max(0, d - 1);
        else if (tokens[i] === ',' && d === 0) return i;
      }
      return -1;
    })();
    // Detect replication `{count{inner}}` when no top-level comma and inner braces match up to endC - 1.
    if (firstComma < 0) {
      let innerBrace = -1, pD = 0, bD = 0;
      for (let i = idx + 1; i < endC; i++) {
        if (tokens[i] === '(') pD++;
        else if (tokens[i] === ')') pD = Math.max(0, pD - 1);
        else if (tokens[i] === '[') bD++;
        else if (tokens[i] === ']') bD = Math.max(0, bD - 1);
        else if (tokens[i] === '{' && pD === 0 && bD === 0) { innerBrace = i; break; }
      }
      if (innerBrace > idx && findMatching(tokens, innerBrace, '{', '}') === endC - 1) {
        const repExpr = tokens.slice(idx, innerBrace).join(' ');
        const repCount = evalConstExpr(repExpr, constants);
        idx = innerBrace + 1;
        const innerW = scanConcat(endC - 1);
        idx = endC;
        return Number.isSafeInteger(repCount) && repCount > 0 && Number.isSafeInteger(innerW) ? repCount * innerW : undefined;
      }
    }
    let totalW = 0;
    let valid = true;
    while (idx < endC) {
      let itemEnd = idx, pD = 0, bD = 0, cD = 0;
      while (itemEnd < endC) {
        const t = tokens[itemEnd];
        if (t === ',' && pD === 0 && bD === 0 && cD === 0) break;
        if (t === '(') pD++;
        else if (t === ')') pD = Math.max(0, pD - 1);
        else if (t === '[') bD++;
        else if (t === ']') bD = Math.max(0, bD - 1);
        else if (t === '{') cD++;
        else if (t === '}') cD = Math.max(0, cD - 1);
        itemEnd++;
      }
      const w = scanRange(itemEnd).width;
      if (Number.isSafeInteger(w)) totalW += w;
      else valid = false;
      idx = itemEnd;
      if (tokens[idx] === ',') idx++;
    }
    return valid && totalW > 0 ? totalW : undefined;
  }

  function scanRange(endIdx) {
    let maxW = 0;
    let prevAtom = undefined;
    let prevConst = false;
    let pendingMul = false;
    while (idx < endIdx) {
      const tok = tokens[idx];
      let curAtom = undefined;
      let curConst = false;
      let isAtom = false;

      if (tok === '*') {
        pendingMul = true;
        idx++;
        continue;
      }
      if (pendingMul && (tok === '-' || tok === '+' || tok === '~' || tok === '!')) {
        idx++;
        continue;
      }
      const litMatch = /^(\d+)\s*'[sS]?[bBdDhHoO][0-9a-fA-F_xXzZ]+$/.exec(tok);
      if (litMatch) {
        isAtom = true;
        curAtom = Number(litMatch[1]);
        idx++;
      } else if (tok === '{') {
        const endC = findMatching(tokens, idx, '{', '}');
        idx++;
        curAtom = scanConcat(endC);
        idx = endC + 1;
        isAtom = true;
      } else if (tok === '(') {
        const endP = findMatching(tokens, idx, '(', ')');
        if (tokens[endP + 1] === "'" && tokens[endP + 2] === '(') {
          const castW = evalConstExpr(tokens.slice(idx + 1, endP).join(' '), constants);
          const castEnd = findMatching(tokens, endP + 2, '(', ')');
          idx = endP + 3;
          scanRange(castEnd);
          idx = castEnd + 1;
          curAtom = Number.isSafeInteger(castW) && castW > 0 ? castW : undefined;
          isAtom = true;
        } else {
          idx++;
          const sub = scanRange(endP);
          curAtom = sub.width;
          curConst = sub.isConst;
          idx = endP + 1;
          isAtom = true;
        }
      } else if ((/^[A-Za-z_$]\w*$/.test(tok) || /^\d+$/.test(tok)) && tokens[idx + 1] === "'" && tokens[idx + 2] === '(') {
        // Explicit SV width cast `W'(...)`: cast sets operand width while inner expression is still inspected for nested `*`.
        const castEnd = findMatching(tokens, idx + 2, '(', ')');
        const castW = widths.get(tok) ?? constants.get(tok) ?? (/^\d+$/.test(tok) ? Number(tok) : undefined);
        idx += 3;
        scanRange(castEnd);
        idx = castEnd + 1;
        curAtom = Number.isSafeInteger(castW) && castW > 0 ? castW : undefined;
        isAtom = true;
      } else if (/^[A-Za-z_$]\w*$/.test(tok)) {
        isAtom = true;
        idx++;
        if ((tok === '$signed' || tok === '$unsigned') && tokens[idx] === '(') {
          const endP = findMatching(tokens, idx, '(', ')');
          idx++;
          const sub = scanRange(endP);
          curAtom = sub.width;
          curConst = sub.isConst;
          idx = endP + 1;
        } else if (tokens[idx] === '(') {
          const endP = findMatching(tokens, idx, '(', ')');
          curAtom = widths.get(tok);
          idx++;
          scanRange(endP);
          idx = endP + 1;
        } else {
          if (!widths.has(tok) && constants.has(tok) && tokens[idx] !== '[') {
            curAtom = undefined;
            curConst = true;
          } else {
            curAtom = widths.get(tok);
            const shape = shapes.get(tok);
            let skipUnpacked = shape?.unpacked ?? 0;
            let dimension = 0;
            let selected = 1;
            while (tokens[idx] === '[') {
              const size = parseSliceWidth();
              if (skipUnpacked > 0) { skipUnpacked--; continue; }
              selected *= size;
              dimension++;
            }
            if (dimension) {
              curAtom = shape ? packedWidth([selected, ...shape.packed.slice(dimension)]) : undefined;
            }
          }
        }
      } else if (/^\d[\d_]*$/.test(tok) || /^'[sS]?[bBdDhHoO][0-9a-fA-F_xXzZ]+$/.test(tok)) {
        // Bare unsized literals scale without forcing an OOC multiply check against another literal/constant.
        isAtom = true;
        curAtom = undefined;
        curConst = true;
        idx++;
      } else {
        pendingMul = false;
        idx++;
        continue;
      }

      if (isAtom) {
        if (pendingMul) note(prevAtom, prevConst, curAtom, curConst);
        pendingMul = false;
        prevAtom = curAtom;
        prevConst = curConst;
        if (Number.isSafeInteger(curAtom) && curAtom > maxW) maxW = curAtom;
      }
    }
    return { width: maxW || undefined, isConst: maxW === 0 && prevConst };
  }

  const {width} = scanRange(tokens.length);
  return { worst, unresolved, width };
}

function assignmentDepth(source, packages, seed = {}) {
  const definitions = new Map(), sinks = [];
  const clean = source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"/g,' ');
  const scopes = clean.match(/\b(?:module|package)\b[\s\S]*?\bend(?:module|package)\b/g) || [clean];
  let depth=0, multiplyChain=0, product=null, unresolvedProduct=false, feedback=null;
  const fullSource = packages + '\n' + clean;
  const constants = extractConstants(fullSource, seed.constants);
  const { widths, shapes, aliases } = productTypes(fullSource, constants);
  for (const [k, v] of seed.widths ?? []) if (!widths.has(k)) widths.set(k, v);
  for (const [k, v] of seed.shapes ?? []) if (!shapes.has(k)) shapes.set(k, v);
  // Local/package functions can contribute the same arithmetic at each call.
  const functions = new Map();
  for (const fn of (clean+'\n'+packages).matchAll(/\bfunction\b[^;]*?\b(\w+)\s*\([^;]*?;([\s\S]*?)\bendfunction\b/g)) {
    const locals=new Map(), outputs=[];
    for(const m of fn[2].matchAll(/\breturn\s+([^;]+);|\b(\w+)\s*=(?!=)\s*([^;]+);/g)){
      if(m[1]||m[2]===fn[1])outputs.push(m[1]??m[3]);
      else locals.set(m[2],[...(locals.get(m[2])??[]),m[3]]);
    }
    functions.set(fn[1],{outputs,locals});
  }
  for (const scope of scopes) {
    definitions.clear(); sinks.length=0;
    const seqDrivers = new Map();
    const body=scope.replace(/^\s*(?:module|package)\b[^;]*;/,'')
      .replace(/\bfunction\b[\s\S]*?\bendfunction\b|\b(?:localparam|parameter)\b[^;]*;/g,'');
    for (const match of body.matchAll(/\b([A-Za-z_]\w*)\s*(?:\[[^;\]]+\]\s*)?(<=|=(?!=))\s*([^;]+);/g)) {
      sinks.push(match[3]);
      if (match[2]==='=') {
        const terms=definitions.get(match[1]) || [];
        terms.push(match[3]); definitions.set(match[1],terms);
      } else {
        const terms=seqDrivers.get(match[1]) || [];
        terms.push(match[3]); seqDrivers.set(match[1],terms);
      }
    }
    const memo=new Map(), visiting=new Set();
    function score(expr,scopeName='') {
      const inspected=inspectProducts(expr,widths,constants,shapes);
      if(inspected.unresolved) unresolvedProduct=true;
      const candidate=inspected.worst;
      if(candidate && (!product || candidate.score>product.score))product=candidate;
      const tokens=expr.match(/[A-Za-z_$]\w*|\*\*|&&|\|\||<<|>>|[+*%&|^?<>\/(),:-]/g) || [];
      let operators=0, child=0;
      const nested=[];
      let term=0, pendingProduct=false, maximum=0, callCost=0;
      const operand=m=>{term=pendingProduct ? 1+Math.max(term,m) : Math.max(term,m);pendingProduct=false;};
      for(const token of tokens) {
        if(token==='('){nested.push([term,pendingProduct,maximum,callCost]);term=0;maximum=0;pendingProduct=false;callCost=0;continue;}
        if(token===')' && nested.length){
          const group=Math.max(term,maximum)+(pendingProduct?1:0);
          [term,pendingProduct,maximum,callCost]=nested.pop();operand(callCost+group);callCost=0;continue;
        }
        if (!/^[A-Za-z_$]/.test(token)) {
          operators++;
          if(token==='*'){if(pendingProduct)operand(0);pendingProduct=true;}
          else {if(pendingProduct)operand(0); maximum=Math.max(maximum,term);term=0;}
          continue;
        }
        const fn=functions.has(token);
        const defs=fn ? functions.get(token).outputs : (scopeName ? functions.get(scopeName).locals : definitions).get(token);
        const key=(fn?'fn:':scopeName+'net:')+token;
        if (!defs || visiting.has(key)) {operand(0);continue;}
        if (!memo.has(key)) {
          visiting.add(key);
          let d=0,m=0;
          for(const item of defs){const value=score(item,fn?token:scopeName);d=Math.max(d,value[0]);m=Math.max(m,value[1]);}
          visiting.delete(key);memo.set(key,[d,m]);
        }
        const value=memo.get(key);child=Math.max(child,value[0]);
        if(fn)callCost=value[1];else operand(value[1]);
      }
      return [operators+child,Math.max(maximum,term+(pendingProduct?1:0))];
    }
    function coneReaches(expr, target, seen = new Set()) {
      for (const [id] of expr.matchAll(/[A-Za-z_$]\w*/g)) {
        if (id === target) return true;
        if (seen.has(id)) continue;
        seen.add(id);
        for (const defExpr of definitions.get(id) ?? []) {
          if (coneReaches(defExpr, target, seen)) return true;
        }
      }
      return false;
    }
    function coneWidestProduct(expr, seen = new Set()) {
      let best = inspectProducts(expr, widths, constants, shapes).worst;
      for (const [id] of expr.matchAll(/[A-Za-z_$]\w*/g)) {
        const key = (functions.has(id) ? 'fn:' : 'net:') + id;
        if (seen.has(key)) continue;
        seen.add(key);
        const defs = functions.has(id)
          ? [...functions.get(id).outputs, ...[...functions.get(id).locals.values()].flat()]
          : (definitions.get(id) ?? []);
        for (const sub of defs) {
          const cand = coneWidestProduct(sub, seen);
          if (cand && (!best || cand.score > best.score)) best = cand;
        }
      }
      return best;
    }
    for(const expr of sinks){const [d,m]=score(expr);depth=Math.max(depth,d);multiplyChain=Math.max(multiplyChain,m);}
    for(const [regName, exprs] of seqDrivers.entries()){
      if(!exprs.some(e=>coneReaches(e,regName)))continue;
      let regDepth=0, regMul=0, regProd=null;
      for(const e of exprs){
        const [d,m]=score(e);
        regDepth=Math.max(regDepth,d); regMul=Math.max(regMul,m);
        const p=coneWidestProduct(e);
        if(p && (!regProd || p.score>regProd.score))regProd=p;
      }
      const rank=Math.max(regDepth,regProd?.score??0);
      if(!feedback || rank>Math.max(feedback.depth,feedback.product?.score??0)){
        feedback={reg:regName,depth:regDepth,multiplyChain:regMul,product:regProd};
      }
    }
  }
  return {depth,multiplyChain,product,unresolvedProduct,feedback,constants,widths,shapes,aliases};
}

const keywords = new Set(('assign always always_comb always_ff always_latch begin end case default else for generate if initial input inout output wire logic reg signed unsigned module return parameter localparam task function typedef assert assume cover property unique unique0 priority').split(' '));

function instances(body) {
  const result = [];
  const pattern = /\b([A-Za-z_$][\w$]*)\b\s*(?=#\s*\(|[A-Za-z_$][\w$]*\s*[\[(])/g;
  let match;
  while ((match = pattern.exec(body))) {
    if (keywords.has(match[1])) continue;
    let pos = pattern.lastIndex;
    let paramText = '';
    if (body[pos] === '#') {
      pos = body.indexOf('(',pos);
      const params = extractBalanced(body,pos);
      if (!params) continue;
      paramText = params.slice(1, -1);
      pos += params.length;
    }
    const rows = [];
    let end;
    do {
      const inst = /^\s*([A-Za-z_$][\w$]*)\s*((?:\[[^\]]+\]\s*)*)\(/.exec(body.slice(pos));
      if (!inst) break;
      pos += inst[0].length-1;
      const group = extractBalanced(body,pos);
      if (!group) break;
      rows.push({type:match[1], array:!!inst[2], params:paramText, args:splitTopLevel(group.slice(1,-1))});
      pos += group.length;
      while (/\s/.test(body[pos] ?? '#')) pos++;
      end = body[pos++];
    } while (end === ',');
    if (end !== ';') continue;
    result.push(...rows);
    pattern.lastIndex = pos;
  }
  return result;
}

// Project local combinational connections into one net graph. Each instance
// has its own net names. Clocked assignments end paths, including blocking
// assignments inside an edge-sensitive process. Feed the resulting graph
// through the same path scorer used for flat RTL.
function hierarchyPaths(source, file, sourceFiles, includeDirs, dependencies, packages, fanout) {
  const modules = new Map();
  const unresolved = new Set();
  const statements = [];
  const hierConstants = new Map();
  const hierWidths = new Map();
  const hierShapes = new Map();
  const screenedChildren = new Set();
  let serial = 0;
  const identifier = /^[A-Za-z_$][\w$]*$/;

  function paramOrder(headerText, bodyText) {
    const names = [];
    const seen = new Set();
    const scanDeclList = text => {
      for (const m of String(text || '').matchAll(/\b([A-Za-z_$]\w*)\s*=/g)) {
        if (!seen.has(m[1])) { seen.add(m[1]); names.push(m[1]); }
      }
    };
    const trim = String(headerText || '').trim();
    if (trim.startsWith('#')) {
      const idx = trim.indexOf('(');
      if (idx >= 0) scanDeclList((extractBalanced(trim, idx) ?? '()').slice(1, -1));
    }
    for (const m of String(bodyText || '').matchAll(/\bparameter\b([^;]+);/g)) scanDeclList(m[1]);
    return names;
  }

  function definitions(text, origin) {
    const found = [];
    for (const [,name,header,body] of text.matchAll(/\bmodule\s+(?:(?:automatic|static)\s+)?([\w$]+)\b([^;]*);([\s\S]*?)\bendmodule\b/g)) {
      let decl = header.trim();
      if (decl.startsWith('#')) {
        decl = decl.slice(1).trimStart();
        decl = decl.slice(extractBalanced(decl, 0)?.length ?? 0).trimStart();
      }
      const ports = [];
      const directions = new Map();
      let direction;
      function portName(item) {
        const head = item.split('=')[0].replace(/\[[^\]]*\]/g,' ').trim();
        return /([A-Za-z_$][\w$]*)$/.exec(head)?.[1];
      }
      for (const item of splitTopLevel((extractBalanced(decl,0) ?? '()').slice(1,-1))) {
        const port = portName(item);
        if (!port) continue;
        direction = /\b(input|output|inout)\b/.exec(item)?.[1] ?? direction;
        ports.push(port);
        if (direction) directions.set(port,direction);
      }
      if (directions.size !== ports.length) {
        for (const [,dir,items] of body.matchAll(/\b(input|output|inout)\b\s+([^;]+);/g)) {
          for (const item of splitTopLevel(items)) directions.set(portName(item),dir);
        }
      }
      const functions = body.match(/\bfunction\b[\s\S]*?\bendfunction\b/g) ?? [];
      const cleanBody = body.replace(/\b(?:function|task)\b[\s\S]*?\bend(?:function|task)\b/g,' ');
      const def = {name, header, body:cleanBody, paramNames:paramOrder(header, cleanBody), functions, ports, directions, origin};
      if (!modules.has(name)) modules.set(name,def);
      found.push(def);
    }
    return found;
  }


  function projectedBody(body, prefix) {
    const combinational = proceduralBlocks(body).alwaysCombs.join('\n');
    const assignments = /\b([A-Za-z_$][\w$]*)\s*(?:\[[^;\]]+\]\s*)?(<=|=(?!=))\s*([^;]+);/g;
    const comb = new Set([...combinational.matchAll(assignments)].map(m=>m[0]));
    // Continuous/declaration assignments propagate. The remaining procedural
    // blocking writes are endpoints unless the parser identified a comb body.
    for (const m of body.matchAll(assignments)) {
      const previousEnd = body.lastIndexOf(';',m.index-1);
      const before = body.slice(previousEnd+1,m.index);
      const continuous = /\b(?:assign|wire|tri)\b[^;]*$/.test(before);
      const op = m[2] === '=' && (continuous || comb.has(m[0])) ? '=' : '<=';
      statements.push(prefix+m[1]+' '+op+' '+qualify(m[3],prefix)+';');
    }
  }
  function qualify(expr, prefix) {
    return String(expr).replace(/(?:\d+\s*)?'[sS]?[bBdDhHoO][0-9a-fA-F_xXzZ]+|\$[A-Za-z_]\w*|\b[A-Za-z_]\w*\b/g,
      tok => (tok.includes("'") || tok.startsWith('$')) ? tok : prefix+tok);
  }

  const roots = definitions(source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"/g,' '),file);
  const calls = new Map();
  function childCalls(def) {
    if (!calls.has(def)) calls.set(def,instances(def.body));
    return calls.get(def);
  }
  if (!roots.some(def=>childCalls(def).length)) return {depth:0,multiplyChain:0,product:null,unresolvedProduct:false,feedback:null,unresolved};
  const pending = [...new Set(sourceFiles().filter(f=>/\.(?:sv|v)$/i.test(f) && path.resolve(f)!==path.resolve(file)))];
  const included = new Map();
  function locate(name) {
    // Prefer the conventional module filename before trying other files in
    // this compilation unit. Parse each candidate only once per analysis.
    const i = pending.findIndex(f=>path.parse(f).name===name);
    if (i>=0) pending.unshift(...pending.splice(i,1));
    while (!modules.has(name) && pending.length) {
      const candidate = pending.shift();
      if (!fs.existsSync(candidate)) continue;
      const used = new Set();
      const expanded = expandIncludes(candidate,includeDirs,new Set(),0,used);
      included.set(candidate,{used,missing:expanded.unresolvedIncludes});
      definitions(expanded.content.replace(/"(?:\\.|[^"\\])*"/g,' '),candidate);
    }
    return modules.get(name);
  }
  function resolveInstanceConstants(def, parentConstants, paramOverrideText) {
    const seed = new Map();
    if (paramOverrideText && paramOverrideText.trim()) {
      const items = splitTopLevel(paramOverrideText);
      for (const [i, raw] of items.entries()) {
        const arg = raw.trim();
        const named = /^\.([A-Za-z_$]\w*)\s*\(([\s\S]*)\)$/.exec(arg);
        const pName = named ? named[1] : def.paramNames[i];
        const pExpr = named ? named[2] : arg;
        if (!pName) continue;
        const val = evalConstExpr(pExpr, parentConstants);
        if (Number.isSafeInteger(val)) seed.set(pName, val);
      }
    }
    return extractConstants((packages ? packages + '\n' : '') + def.header + '\n' + def.body, seed);
  }
  function expand(def, prefix, ancestors, parentConstants = new Map(), paramOverrideText = '') {
    if (ancestors.has(def.name) || ancestors.size >= 64 || serial >= 4096) {
      unresolved.add(def.name);
      return;
    }
    const localConstants = resolveInstanceConstants(def, parentConstants, paramOverrideText);
    const { widths: localWidths, shapes: localShapes, aliases } = productTypes(
      (packages ? packages + '\n' : '') + def.header + '\n' + def.body,
      localConstants
    );
    for (const [k, v] of localConstants) hierConstants.set(prefix + k, v);
    for (const [k, v] of localWidths) hierWidths.set(prefix + k, v);
    for (const [k, v] of localShapes) hierShapes.set(prefix + k, v);

    // Instance overrides can turn an otherwise narrow child enable into a broadcast.
    const variant = ancestors.size && /\b(?:if|case[xz]?)\b|\?/.test(def.body)
      ? def.name+JSON.stringify([...localConstants]) : null;
    if (variant && !screenedChildren.has(variant)) {
      screenedChildren.add(variant);
      const child = analyzeFanout(def.header+';'+def.body,packages,{
        constants:localConstants,widths:localWidths,shapes:localShapes,aliases,
      });
      for (const [signal,count] of child.counts) {
        const key=def.name+'.'+signal;
        fanout.counts.set(key,Math.max(fanout.counts.get(key) ?? 0,count));
      }
      fanout.unresolvedLoops.push(...child.unresolvedLoops);
      for (const target of child.unresolvedWidths) fanout.unresolvedWidths.add(def.name+'.'+target);
    }

    for (const fn of def.functions) {
      statements.push(fn.replace(/(?:\d+\s*)?'[sS]?[bBdDhHoO][0-9a-fA-F_xXzZ]+|\$[A-Za-z_]\w*|\b[A-Za-z_$][\w$]*/g, word =>
        (word.includes("'") || word.startsWith('$') || ['function','endfunction','return','logic','bit','reg','int','integer','signed','unsigned','input','output','inout','automatic'].includes(word))
          ? word
          : prefix+word));
    }
    projectedBody(def.body,prefix);
    const chain = new Set(ancestors).add(def.name);
    for (const call of childCalls(def)) {
      if (call.array) { unresolved.add(call.type+'[]'); continue; }
      const child = locate(call.type);
      if (!child) { unresolved.add(call.type); continue; }
      if (serial>=4096) { unresolved.add(call.type); break; }
      dependencies.add(path.resolve(child.origin));
      for (const used of included.get(child.origin)?.used ?? []) dependencies.add(used);
      for (const missing of included.get(child.origin)?.missing ?? []) unresolved.add(missing);
      const childPrefix = 'inst'+(++serial)+'__';
      expand(child, childPrefix, chain, localConstants, call.params);
      const connections = new Map();
      let wildcard = false;
      for (const [idx,raw] of call.args.entries()) {
        const arg = raw.trim();
        if (arg==='.*') { wildcard=true; continue; }
        const named = /^\.(\w+)(?:\s*\(([\s\S]*)\))?$/.exec(arg);
        connections.set(named?.[1] ?? child.ports[idx],named ? (named[2] ?? named[1]) : arg);
      }
      for (const port of child.ports) {
        const expr = connections.get(port) ?? (wildcard ? port : '');
        if (!expr.trim()) continue;
        const dir = child.directions.get(port);
        if (dir === 'input') statements.push(childPrefix+port+' = '+qualify(expr,prefix)+';');
        else if (dir === 'output' && identifier.test(expr.trim())) statements.push(prefix+expr.trim()+' = '+childPrefix+port+';');
        else unresolved.add(call.type+'.'+port);
      }
    }
  }
  const rootSeed = extractConstants((packages ? packages + '\n' : '') + source);
  for (const def of roots.filter(def=>childCalls(def).length)) expand(def,'root'+(++serial)+'__',new Set(),rootSeed,'');
  try {
    const scored = assignmentDepth(statements.join('\n'), packages, {
      constants: hierConstants,
      widths: hierWidths,
      shapes: hierShapes,
    });
    const fb = scored.feedback
      ? { ...scored.feedback, reg: scored.feedback.reg.replace(/^(?:root|inst)\d+__/, '') }
      : null;
    return {
      depth: scored.depth,
      multiplyChain: scored.multiplyChain,
      product: scored.product,
      unresolvedProduct: scored.unresolvedProduct,
      feedback: fb,
      unresolved,
    };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    unresolved.add('hierarchy depth');
    return {depth:0,multiplyChain:0,product:null,unresolvedProduct:false,feedback:null,unresolved};
  }
}

function expandIncludes(filePath, includeDirs = [], seen = new Set(), depth = 0, dependencies = new Set()) {
  const abs = path.resolve(filePath);
  dependencies.add(abs);
  if (depth > 16 || seen.has(abs)) return { content: '', unresolvedIncludes: [] };
  seen.add(abs);
  const raw = fs.readFileSync(abs, 'utf8');
  // Preserve line breaks while masking comments so commented-out `include directives are ignored.
  const commentMasked = raw.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, m => m.replace(/[^\n]/g, ' '));
  const unresolvedIncludes = [];
  const searchDirs = [...new Set([path.dirname(abs), ...includeDirs.map(d => path.resolve(d))])];
  const expanded = commentMasked.replace(/^[ \t]*`include\s+"([^"\r\n]+)"[^\r\n]*/gm, (full, inc) => {
    for (const dir of searchDirs) {
      const candidate = path.resolve(dir, inc);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const sub = expandIncludes(candidate, searchDirs, new Set(seen), depth + 1, dependencies);
        unresolvedIncludes.push(...sub.unresolvedIncludes);
        return sub.content;
      }
    }
    unresolvedIncludes.push(inc);
    for (const dir of searchDirs) dependencies.add(path.resolve(dir,inc));
    return full;
  });
  return { content: expanded, unresolvedIncludes: [...new Set(unresolvedIncludes)] };
}

function analyzeFile(filePath, options = {}) {
  let content, unresolvedIncludes = [];
  const dependencies = new Set();
  const includeDirs = [path.dirname(filePath),...(options.packageFiles ?? []).map(f=>path.dirname(f))];
  let localFiles;
  const compilationFiles = () => {
    if (!localFiles) {
      const dir = path.dirname(filePath);
      const nearby = fs.readdirSync(dir,{withFileTypes:true}).filter(e=>e.isFile() && /\.(?:svh?|vh?)$/i.test(e.name));
      localFiles = [...new Set([...(options.packageFiles ?? []),...nearby.map(e=>path.join(dir,e.name))])];
    }
    return localFiles;
  };
  try {
    ({ content, unresolvedIncludes } = expandIncludes(filePath, includeDirs,new Set(),0,dependencies));
  } catch {
    return { error: `无法读取文件: ${filePath}` };
  }

  const fileName = filePath.split(/[/\\]/).pop();

  // 提取模块名
  const modMatch = content.match(/module\s+(\w+)/);
  const moduleName = modMatch ? modMatch[1] : fileName;

  const {alwaysCombs,maxNesting} = proceduralBlocks(content);

  // 计算逻辑级数
  let maxLogicLevel = 0;
  let worstCombLine = '';
  for (const body of alwaysCombs) {
    const level = estimateLogicLevel(body);
    if (level > maxLogicLevel) {
      maxLogicLevel = level;
      // 找最深的行
      const lines = body.split('\n');
      for (const line of lines) {
        const ops = (line.match(/[+\-*/&|^%<>]=?/g) || []).length;
        const ternary = (line.match(/\?/g) || []).length;
        if (Math.max(ops, ternary) === level) {
          worstCombLine = line.trim().slice(0, 60);
        }
      }
    }
  }

  // 计算扇出
  const imports=new Set([...content.matchAll(/\b(?:import\s+)?([a-zA-Z_]\w*)::/g)].map(m=>m[1]));
  const packages=[];
  if(imports.size){
    for(const file of compilationFiles()){
      if(path.resolve(file)===path.resolve(filePath))continue;
      if(!fs.existsSync(file))continue;
      const src=fs.readFileSync(file,'utf8').replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g,'');
      for(const m of src.matchAll(/\bpackage\s+(\w+)\b[\s\S]*?\bendpackage\b/g)) if(imports.delete(m[1])){
        packages.push(m[0]); dependencies.add(path.resolve(file));
      }
      if(!imports.size)break;
    }
  }
  const paths = assignmentDepth(content,packages.join('\n'));
  const flatProduct = paths.product;
  const hierarchyFiles = options.packageFiles ? () => options.packageFiles : compilationFiles;
  const fanout = analyzeFanout(content,packages.join('\n'),paths);
  const hierarchy = hierarchyPaths(content,filePath,hierarchyFiles,includeDirs,dependencies,packages.join('\n'),fanout);
  paths.depth = Math.max(paths.depth,hierarchy.depth);
  paths.multiplyChain = Math.max(paths.multiplyChain,hierarchy.multiplyChain);
  if (hierarchy.product && (!paths.product || hierarchy.product.score > paths.product.score)) paths.product = hierarchy.product;
  if (hierarchy.unresolvedProduct) paths.unresolvedProduct = true;
  if (hierarchy.feedback) {
    const curScore = paths.feedback ? Math.max(paths.feedback.depth, paths.feedback.product?.score ?? 0) : -1;
    const hScore = Math.max(hierarchy.feedback.depth, hierarchy.feedback.product?.score ?? 0);
    if (!paths.feedback || (hierarchy.feedback.multiplyChain >= 2 && paths.feedback.multiplyChain < 2) || hScore > curScore) {
      paths.feedback = hierarchy.feedback;
    }
  }
  if(paths.depth>maxLogicLevel) worstCombLine='';
  maxLogicLevel = Math.max(maxLogicLevel,paths.depth);
  const { counts: fanoutMap, unresolvedLoops } = fanout;
  let maxFanout = 0;
  let worstSignal = '';
  for (const [sig, count] of fanoutMap) {
    if (count > maxFanout) {
      maxFanout = count;
      worstSignal = sig;
    }
  }

  // 汇总结果
  const violations = [];

  const defaultLogicLimit=(Number.isFinite(options.periodNs) && options.periodNs>0)
    ? Math.max(4,Math.floor(options.periodNs*2))
    : THRESHOLDS.MAX_LOGIC_LEVEL;
  const logicLimit=options.maxLogicLevels??defaultLogicLimit;
  const seenProducts = new Set();
  for (const prod of [flatProduct, hierarchy.product]) {
    if (!prod || prod.score <= logicLimit) continue;
    const key = prod.a + 'x' + prod.b;
    if (seenProducts.has(key)) continue;
    seenProducts.add(key);
    violations.push({type:'宽乘法风险',severity:'HIGH',actual:prod.score,threshold:logicLimit,
      detail:'动态乘法 '+prod.a+'×'+prod.b+' 位，位宽筛查分数 '+prod.score+' 超过 '+logicLimit+'；请用目标器件和时钟的叶级 OOC 报告签收。'});
  }
  if (paths.multiplyChain>=2) {
    violations.push({type:'连续乘法链',severity:'HIGH',actual:paths.multiplyChain,
      detail:'单拍路径包含 '+paths.multiplyChain+' 级连续乘法，请核对目标 OOC 时序。'});
  }
  if(paths.unresolvedProduct){
    violations.push({type:'未解析的乘法位宽',severity:'HIGH',
      detail:'存在无法静态确定位宽的动态乘法；请用目标器件和时钟的叶级 OOC 报告签收。'});
  }
  if (fanout.unresolvedWidths.size) {
    violations.push({type:'控制扇出位宽未解析',severity:'HIGH',timingStatus:'unverified',
      detail:'unverified：无法确定受控目标 '+[...fanout.unresolvedWidths].slice(0,3).join(', ')+' 的位宽，请用目标器件和时钟的 OOC 报告签收。'});
  }
  if(unresolvedLoops.length){
    violations.push({type:'未解析的循环边界',severity:'HIGH',
      detail:'存在无法静态求值的循环边界（'+unresolvedLoops[0]+'）；请用目标器件和时钟的叶级 OOC 报告签收。'});
  }
  if(paths.feedback){
    const fbScore=Math.max(paths.feedback.depth,paths.feedback.product?.score??0);
    if(fbScore>logicLimit || paths.feedback.multiplyChain>=2){
      const mulNote=paths.feedback.product ? '，含 '+paths.feedback.product.a+'×'+paths.feedback.product.b+' 位乘法' : '';
      violations.push({type:'紧反馈环路风险',severity:'HIGH',actual:fbScore,threshold:logicLimit,
        detail:'寄存器 '+paths.feedback.reg+' 存在单拍自反馈环路（组合依赖 '+paths.feedback.depth+mulNote+'，阈值 '+logicLimit+'）；禁止盲目单路插拍破坏迭代间隔，须采用代数重定时/展开或用目标器件 OOC 报告签收。'});
    }
  }
  if(imports.size)violations.push({type:'未解析的包',severity:'HIGH',
    detail:'包依赖未验证：'+[...imports].join(', ')+'；请提供编译源清单后复核。'});
  if(unresolvedIncludes.length)violations.push({type:'未解析的包含文件',severity:'HIGH',
    detail:'包含文件未找到：'+unresolvedIncludes.join(', ')+'；请补全源清单或用目标器件 OOC 报告签收。'});
  if (maxLogicLevel > logicLimit) {
    violations.push({
      type: '逻辑级数超标',
      severity: 'HIGH',
      actual: maxLogicLevel,
      threshold: logicLimit,
      detail: `组合依赖估算 ${maxLogicLevel}（筛查阈值 ${logicLimit}）。用实际时钟与 OOC 核对，反馈路径须先评估循环延迟。`,
      location: worstCombLine ? `最深层赋值: ${worstCombLine}` : '',
    });
  }

  const fanoutLimit=options.maxFanout??THRESHOLDS.MAX_FANOUT;
  if (maxFanout > fanoutLimit) {
    violations.push({
      type: '扇出超标',
      severity: 'HIGH',
      actual: maxFanout,
      threshold: fanoutLimit,
      detail: `信号 ${worstSignal} 的估算扇出为 ${maxFanout}，超过筛查阈值 ${fanoutLimit}。请用目标器件和时钟的 OOC 报告核对实际扇出与时序。`,
      location: `最差信号: ${worstSignal}`,
    });
  }

  if (hierarchy.unresolved.size) {
    violations.push({type:'未解析的实例路径',severity:'HIGH',
      detail:'无法核实实例的组合连接 '+[...hierarchy.unresolved].join(', ')+'；请提供子模块源码或目标 OOC 报告。'});
  }
  if (maxNesting > THRESHOLDS.MAX_NESTING) {
    violations.push({
      type: '嵌套深度超标',
      severity: 'MEDIUM',
      actual: maxNesting,
      threshold: THRESHOLDS.MAX_NESTING,
      detail: `嵌套深度 ${maxNesting} 层 (阈值 ${THRESHOLDS.MAX_NESTING}) — 需拆分状态机或逻辑`,
      location: '',
    });
  }

  return {
    moduleName,
    fileName,
    dependencies:[...dependencies],
    metrics: {
      unresolvedPackages: [...imports],
      widestProduct: paths.product,
      multiplyChain: paths.multiplyChain,
      feedbackLoop: paths.feedback,
      logicLimit, fanoutLimit,
      maxLogicLevel,
      maxFanout,
      maxNesting,
      alwaysCombCount: alwaysCombs.length,
      signalCount: fanoutMap.size,
    },
    violations,
  };
}

const {projectFile} = require('../lib/hdl-phase-readiness.cjs');

function moduleSources(root, mod, inputs) {
  const local = path.join(root,'01_src','00_hdl',mod);
  const files = [...inputs];
  if (fs.existsSync(local) && fs.statSync(local).isDirectory()) {
    for (const entry of fs.readdirSync(local,{withFileTypes:true})) {
      if (entry.isFile()) files.push(path.relative(root,path.join(local,entry.name)));
    }
  }
  for (const dir of ['rtl','01_src/00_hdl']) {
    for (const ext of ['sv','v']) files.push(dir+'/'+mod+'.'+ext);
  }
  return [...new Set(files.filter(f=>/\.(?:svh?|vh?)$/i.test(f)).map(f=>projectFile(root,f)).filter(Boolean))];
}

// Without a proven per-domain cone mapping the fastest signed clock bounds the screen.
function screeningOptions(spec) {
  const clocks = spec.additionalClocks ?? {};
  if (typeof clocks!=='object' || Array.isArray(clocks)) throw Error('invalid additionalClocks');
  const periods = Object.values(clocks);
  if (spec.periodNs!==undefined) periods.push(spec.periodNs);
  if (periods.some(p=>!Number.isFinite(p) || p<=0)) throw Error('invalid periodNs or additionalClocks');
  for (const key of ['maxLogicLevels','maxFanout']) {
    if (spec[key]!==undefined && (!Number.isSafeInteger(spec[key]) || spec[key]<0)) throw Error('invalid '+key);
  }
  return {periodNs:periods.length ? Math.min(...periods) : undefined,
    maxLogicLevels:spec.maxLogicLevels,maxFanout:spec.maxFanout};
}

function findPlanRoot(file, cwd) {
  for (let dir=path.dirname(file); ; dir=path.dirname(dir)) {
    if (fs.existsSync(path.join(dir,'var/workflow/p3-plan.json'))) return dir;
    if (path.dirname(dir)===dir) return path.resolve(cwd);
  }
}

// Both the write hook and the CLI inspect every affected consumer of a shared source.
function screenProjectFile(file, cwd=process.cwd(), fallback=true) {
  const edited=path.resolve(file);
  const header=/\.(?:svh|vh)$/i.test(edited);
  const root=findPlanRoot(edited,cwd);
  const planRel='var/workflow/p3-plan.json';
  const plan=projectFile(root,planRel);
  const reports=[];
  let timing={}, planHash, warning;
  if (plan) {
    try {
      const bytes=fs.readFileSync(plan);
      timing=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,'')).leafTiming ?? {};
      planHash=require('node:crypto').createHash('sha256').update(bytes).digest('hex');
    } catch { warning='P3 计划无法解析'; }
  }
  function scan(primary,options,mod,problem) {
    if (!/\.(?:sv|v)$/i.test(primary)) return;
    const report=analyzeFile(primary,options);
    if (path.relative(primary,edited)!=='' && !report.dependencies?.some(f=>path.relative(f,edited)==='')) return;
    reports.push({primary,mod,periodNs:options.periodNs,problem,report});
  }
  for (const [mod,spec] of Object.entries(timing)) {
    if (!spec || !/^[\w$.-]+$/.test(mod)) continue;
    const inputs=Array.isArray(spec.inputs) ? spec.inputs.filter(f=>typeof f==='string') : [];
    const local=path.join(root,'01_src','00_hdl',mod);
    const standard=['rtl','01_src/00_hdl'].some(dir=>['sv','v'].some(ext=>path.relative(edited,path.resolve(root,dir,mod+'.'+ext))===''));
    if (!header && path.relative(path.dirname(edited),local)!=='' && !standard &&
        !inputs.some(f=>path.relative(edited,path.resolve(root,f))==='')) continue;
    const sources=moduleSources(root,mod,inputs);
    const prep=projectFile(root,'var/workflow/p3/'+mod+'.json');
    let options={}, problem;
    try {
      if (!prep) throw Error('缺少 P3 记录');
      const record=JSON.parse(fs.readFileSync(prep,'utf8').replace(/^\uFEFF/,''));
      if (record.module!==mod || record.hashes?.[planRel]!==planHash) throw Error('P3 记录与当前计划不匹配');
      options=screeningOptions(spec);
    } catch (error) { problem=error.message; }
    for (const primary of sources) scan(primary,{...options,packageFiles:sources},mod,problem);
  }
  if (!reports.length && fallback) {
    if (header) {
      for (const entry of fs.readdirSync(path.dirname(edited),{withFileTypes:true})) {
        if (entry.isFile()) scan(path.join(path.dirname(edited),entry.name),{},null,warning);
      }
    } else scan(edited,{},null,warning);
  }
  return reports;
}

function main() {
  const args=process.argv.slice(2);
  if (!args.length) {
    args.push(...fs.readFileSync(0,'utf8').split('\n').map(s=>s.trim()).filter(Boolean));
    if (!args.length) {
      console.log('用法: node logic-analyzer.cjs <file.sv> 或管道传路径');
      return;
    }
  }
  for (const file of args) {
    const results=fs.existsSync(file) ? screenProjectFile(file) : [];
    if (!results.length) {
      console.error('[LogicAnalyzer] 找不到文件或可分析的编译单元: '+file);
      process.exitCode=2;
    }
    for (const {primary,mod,periodNs,problem,report} of results) {
      if (report.error) {
        console.error('[LogicAnalyzer] '+report.error);
        process.exitCode=2;
        continue;
      }
      const source=mod && !problem ? 'P3 '+mod : '默认筛查';
      const clock=periodNs===undefined ? '' : ', '+periodNs+' ns';
      const m=report.metrics;
      console.log('\n'+primary+' ('+report.moduleName+', '+source+clock+')');
      console.log('  组合依赖估算: '+m.maxLogicLevel+' / '+m.logicLimit);
      console.log('  最大扇出: '+m.maxFanout+' / '+m.fanoutLimit);
      console.log('  嵌套深度: '+m.maxNesting+' / '+THRESHOLDS.MAX_NESTING);
      console.log('  always_comb: '+m.alwaysCombCount+' 块');
      if (problem) console.error('  [UNVERIFIED] '+problem);
      for (const v of report.violations) {
        console.log('  ['+(v.severity==='HIGH'?'FAIL':'WARN')+'] '+v.detail);
        if (v.location) console.log('        '+v.location);
      }
      if (problem || report.violations.length) process.exitCode=2;
      else console.log('  [PASS] 静态筛查通过');
    }
  }
}

module.exports = { analyzeFile, THRESHOLDS, instances, screenProjectFile, moduleSources, screeningOptions };
if (require.main === module) main();
