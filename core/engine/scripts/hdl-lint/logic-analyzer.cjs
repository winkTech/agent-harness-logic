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
 * 阈值 (符合 FPGA 设计最佳实践):
 *   MAX_LOGIC_LEVEL:   8  (超过需流水线拆分)
 *   MAX_FANOUT:      1000 (超过需寄存器复制)
 *   MAX_NESTING:       4  (超过需状态机拆分)
 */

'use strict';

const fs = require('fs');
const path = require('node:path');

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

/**
 * 计算扇出: 统计每个信号在模块中被引用的次数（排除声明行）。
 */
function estimateFanout(content) {
  const names = new Set();
  const source = content.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"/g, ' ');
  // Match declarations in ANSI port lists and module bodies. Keep initializer
  // expressions for the second pass so their RHS dependencies are counted.
  const declaration = /\b(?:input|output|inout|wire|reg|logic)\s+(?:(?:wire|logic|reg|signed|unsigned)\s+)*(?:\[[^\]]+\]\s*)*([A-Za-z_$][\w$]*(?:\s*,\s*(?!(?:input|output|inout|wire|reg|logic)\b)[A-Za-z_$][\w$]*)*)/g;
  const body = source.replace(declaration, (_, list) => {
    for (const name of list.split(',')) names.add(name.trim());
    return ' ';
  });
  const sinks = body.replace(/\.\w+(?=\s*\()/g, ' ')
    .replace(/\b[\w$]+(?:\s*\[[^\]]+\])*\s*(?=(?:<=|=(?!=)))/g, ' ');
  const counts = new Map();
  for (const [name] of sinks.matchAll(/[A-Za-z_$][\w$]*/g)) {
    if (names.has(name)) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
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
function productWidths(source) {
  const widths=new Map(), constants=new Map();
  for(const m of source.matchAll(/\b(?:localparam|parameter)\s+(?:(?:int|integer|unsigned|signed)\s+)*(\w+)\s*=\s*(\d+)\b/g))
    constants.set(m[1],Number(m[2]));
  function bound(s) {
    const m=/^(\w+)\s*(?:([+-])\s*(\d+))?$/.exec(s.trim());
    if(!m)return NaN;
    return (constants.get(m[1])??Number(m[1]))+(m[2]==='-'?-1:1)*Number(m[3]??0);
  }
  for(const m of source.matchAll(/\b(?:logic|reg|wire|bit|input|output)\s+(?:(?:signed|unsigned|wire|reg|logic|bit)\s+)*\[([^\]:]+):([^\]]+)\]\s*([A-Za-z_$][\w$]*(?:\s*,\s*(?!(?:input|output|inout|wire|logic|reg)\b)[A-Za-z_$][\w$]*)*)/g)) {
    const bits=1+Math.abs(bound(m[1])-bound(m[2]));
    if(Number.isSafeInteger(bits)) for(const name of m[3].split(','))widths.set(name.trim(),bits);
  }
  // Propagate packed typedefs such as "typedef logic signed [127:0] wide_t".
  const aliases=[...source.matchAll(/\btypedef\s+(?:logic|bit|reg)\s+(?:(?:signed|unsigned)\s+)?\[[^\]]+\]\s+(\w+)/g)];
  for(const [,alias] of aliases) {
    if(!widths.has(alias))continue;
    for(const [,names] of source.matchAll(new RegExp('\\b'+alias+'\\s+(\\w+(?:\\s*,\\s*\\w+)*)','g')))
      for(const name of names.split(',')) widths.set(name.trim(),widths.get(alias));
  }
  return widths;
}

function widestProduct(expr,widths) {
  let worst=null;
  // Casts replace the operand width. Keep their argument opaque, including a
  // concatenation or a part select. An explicit select narrows an uncast net.
  const atom=String.raw`(?:([A-Za-z_$]\w*|\d+)'\s*\([^()]*\)|([A-Za-z_$]\w*)(?:\s*\[\s*(\d+)\s*:\s*(\d+)\s*\])?)`;
  function bits(m,start) {
    if(m[start])return widths.get(m[start])??Number(m[start]);
    return m[start+2]===undefined?widths.get(m[start+1]):1+Math.abs(Number(m[start+2])-Number(m[start+3]));
  }
  for(const m of expr.matchAll(new RegExp('(?=(?<![\\w$])'+atom+'\\s*\\*\\s*'+atom+'(?![\\w$]))','g'))) {
    const a=bits(m,1), b=bits(m,5);
    if(!Number.isSafeInteger(a)||!Number.isSafeInteger(b)||Math.min(a,b)<2)continue;
    const score=Math.ceil(Math.log2(Math.min(a,b)))+Math.ceil(Math.log2(a+b));
    if(!worst||score>worst.score)worst={a,b,score};
  }
  return worst;
}

function assignmentDepth(source,packages) {
  const definitions = new Map(), sinks = [];
  const clean = source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"/g,' ');
  const scopes = clean.match(/\b(?:module|package)\b[\s\S]*?\bend(?:module|package)\b/g) || [clean];
  let depth=0, multiplyChain=0, product=null;
  const widths=productWidths(packages+'\n'+clean);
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
    const body=scope.replace(/^\s*(?:module|package)\b[^;]*;/,'')
      .replace(/\bfunction\b[\s\S]*?\bendfunction\b|\b(?:localparam|parameter)\b[^;]*;/g,'');
    for (const match of body.matchAll(/\b([A-Za-z_]\w*)\s*(?:\[[^;\]]+\]\s*)?(<=|=(?!=))\s*([^;]+);/g)) {
      sinks.push(match[3]);
      if (match[2]==='=') {
        const terms=definitions.get(match[1]) || [];
        terms.push(match[3]); definitions.set(match[1],terms);
      }
    }
    const memo=new Map(), visiting=new Set();
    function score(expr,scopeName='') {
      const candidate=widestProduct(expr,widths);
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
    for(const expr of sinks){const [d,m]=score(expr);depth=Math.max(depth,d);multiplyChain=Math.max(multiplyChain,m);}
  }
  return {depth,multiplyChain,product};
}

function analyzeFile(filePath, options = {}) {
  let content;
  try { content = fs.readFileSync(filePath, 'utf8'); } catch {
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
    const dir=path.dirname(filePath);
    const siblings=fs.readdirSync(dir,{withFileTypes:true}).filter(e=>e.isFile() && /\.svh?$/i.test(e.name)).map(e=>path.join(dir,e.name));
    for(const file of new Set([...(options.packageFiles??[]),...siblings])){
      if(path.resolve(file)===path.resolve(filePath))continue;
      const src=fs.readFileSync(file,'utf8').replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g,'');
      for(const m of src.matchAll(/\bpackage\s+(\w+)\b[\s\S]*?\bendpackage\b/g)) if(imports.delete(m[1]))packages.push(m[0]);
      if(!imports.size)break;
    }
  }
  const paths = assignmentDepth(content,packages.join('\n'));
  if(paths.depth>maxLogicLevel) worstCombLine='';
  maxLogicLevel = Math.max(maxLogicLevel,paths.depth);
  const fanoutMap = estimateFanout(content);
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

  const logicLimit=options.maxLogicLevels??THRESHOLDS.MAX_LOGIC_LEVEL;
  if(paths.product && paths.product.score>logicLimit){
    const {a,b,score}=paths.product;
    violations.push({type:'宽乘法风险',severity:'HIGH',actual:score,threshold:logicLimit,
      detail:'动态乘法 '+a+'×'+b+' 位，位宽筛查分数 '+score+' 超过 '+logicLimit+'；请用目标器件和时钟的叶级 OOC 报告签收。'});
  }
  if(imports.size)violations.push({type:'未解析的包',severity:'HIGH',
    detail:'包依赖未验证：'+[...imports].join(', ')+'；请提供编译源清单后复核。'});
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
      detail: `信号 ${worstSignal} 的引用数为 ${maxFanout}，超过筛查阈值 ${fanoutLimit}。请结合目标时钟和原生扇出报告评估控制路径。`,
      location: `最差信号: ${worstSignal}`,
    });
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
    metrics: {
      unresolvedPackages: [...imports],
      widestProduct: paths.product,
      multiplyChain: paths.multiplyChain,
      maxLogicLevel,
      maxFanout,
      maxNesting,
      alwaysCombCount: alwaysCombs.length,
      signalCount: fanoutMap.size,
    },
    violations,
  };
}

// ── CLI ──────────────────────────────────────────────────────────────────────

function main() {
  const args = process.argv.slice(2);

  if (args.length === 0) {
    // 从 stdin 读取文件路径
    const stdin = fs.readFileSync(0, 'utf8').trim();
    if (!stdin) {
      console.log('用法: node logic-analyzer.cjs <file.sv> 或 管道传路径');
      process.exit(0);
    }
    args.push(...stdin.split('\n').map(s => s.trim()).filter(Boolean));
  }

  let allViolations = [];
  let hasError = false;

  for (const filePath of args) {
    if (!fs.existsSync(filePath)) {
      console.error(`[LogicAnalyzer] 文件不存在: ${filePath}`);
      continue;
    }

    const result = analyzeFile(filePath);

    if (result.error) {
      console.error(`[LogicAnalyzer] ${result.error}`);
      continue;
    }

    console.log(`\n${result.fileName} (${result.moduleName}):`);
    console.log(`  组合逻辑级数: ${result.metrics.maxLogicLevel} / ${THRESHOLDS.MAX_LOGIC_LEVEL}`);
    console.log(`  最大扇出:     ${result.metrics.maxFanout} / ${THRESHOLDS.MAX_FANOUT}`);
    console.log(`  嵌套深度:     ${result.metrics.maxNesting} / ${THRESHOLDS.MAX_NESTING}`);
    console.log(`  always_comb:  ${result.metrics.alwaysCombCount} 块`);

    if (result.violations.length > 0) {
      hasError = true;
      allViolations.push(...result.violations);
      for (const v of result.violations) {
        const tag = v.severity === 'HIGH' ? 'FAIL' : 'WARN';
        console.log(`  [${tag}] ${v.detail}`);
        if (v.location) console.log(`        ${v.location}`);
      }
    } else {
      console.log(`  [PASS] 全部指标正常`);
    }
  }

  console.log('');
  if (hasError) {
    process.exit(2);
  }
}

if (require.main === module) {
  main();
}

module.exports = { analyzeFile, THRESHOLDS };
