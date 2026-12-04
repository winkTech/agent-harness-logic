---
name: vivado-flow
description: Vivado 非工程模式全流程驱动 — 一条命令跑 RTL DRC → 综合 → 优化 → 布局 → 布线 → 比特流，逐阶段存 DCP 可断点续跑，产出 flow_summary.json 结构化证据（WNS/WHS/资源/方法学/CDC/功耗）。用于跑综合实现、拿时序资源数据、做 CBB 的 out-of-context 评估、以及"设计能不能收敛"这类必须有报告支撑的判定。只写 RTL 不跑工具时用 hdl-coding。
version: 1.1.0
---

# Vivado Flow — 非工程模式全流程驱动

**脚本**: `skills/vivado-flow/scripts/vivado_flow.tcl`

## 为什么用它

仿真只证明功能对，证明不了综合器把代码变成了什么。资源够不够、时序收不收敛、BRAM/DSP
推断成没成功 —— 这些只能靠 Vivado 报告。本脚本把整条流程脚本化，并把判定所需的数字
汇总成一个 JSON，**下游读 JSON，不要让人去 .rpt 里抄数字**。

## 调用

```bash
vivado -mode batch -nojournal -nolog \
  -source skills/vivado-flow/scripts/vivado_flow.tcl \
  -tclargs -top <顶层> -part <器件> -src <源目录> -xdc <约束目录> -out <输出目录> \
           -from <起始阶段> -to <结束阶段>
```

常用组合：

```bash
# RTL 体检（秒~分钟级，每次改完 RTL 都该跑）
... -tclargs -top top -part xc7a100tcsg324-2 -src 01_src/00_hdl -out 04_prj -from rtlcheck -to rtlcheck

# 综合 + 全套证据（顶层集成后）
... -tclargs -top top -part xc7a100tcsg324-2 -src 01_src/00_hdl -xdc 03_xdc -out 04_prj -from rtlcheck -to synth

# 综合失败修完后，从 DCP 续跑实现，不必重综合
... -tclargs -top top -part xc7a100tcsg324-2 -src 01_src/00_hdl -xdc 03_xdc -out 04_prj -from opt -to route

# 单个 CBB 的资源/Fmax 评估（只需一份 create_clock 约束）
... -tclargs -top rrc_polyphase_fir -part xc7a100tcsg324-2 -src rtl -xdc xdc -out out -mode ooc -to synth

# 出比特流
... -tclargs -top top -part xc7a100tcsg324-2 -src 01_src/00_hdl -xdc 03_xdc -out 04_prj -to bitstream
```

参数多时用配置文件，CLI 覆盖配置文件：

```bash
... -tclargs -cfg skills/vivado-flow/templates/flow.cfg -to route
```

## 阶段与产物

`-from` / `-to` 从下表取值，区间闭合。

| 阶段 | 做什么 | 产物 |
|:-----|:-------|:-----|
| `rtlcheck` | 只 elaborate，跑 RTL DRC + 方法学 | `rpt/rtl_drc.rpt`、`rtl_methodology.rpt` |
| `synth` | 综合 + 全套证据报告 | `dcp/post_synth.dcp` + 利用率/时序/方法学/CDC/控制集/扇出 |
| `opt` | `opt_design` | `dcp/post_opt.dcp` |
| `place` | 布局（+ `phys_opt_design`） | `dcp/post_place.dcp` + 布局后时序 |
| `route` | 布线 | `dcp/post_route.dcp` + 时序/DRC/功耗 |
| `bitstream` | 生成位流 | `bit/<top>.bit`；Versal 自动切 `write_device_image` 出 `.pdi` |

输出根目录默认 `04_prj`，下分 `rpt/` `dcp/` `bit/`。

综合迭代可使用 `-from synth -to synth -synth-reports quick`。Vivado 写完
`dcp/post_synth.dcp` 和全设计时序报告后，即可读取 `rpt/synth_timing.json`。
其中 `synth_design_completed` 表示网表和检查点已生成，`timing_met` 表示综合估算是否满足报告中的时序约束。
该文件包含 WNS、WHS、setup/hold 失败端点数和最差路径。时序未知时 `timing_met` 为 `null`。
快速模式保留利用率、DRC、方法学和 CDC 报告，省去 QoR suggestions 等可选诊断。负时序或未知时序返回失败。
默认 `full` 同样提前写出时序结果，并按原门禁生成全套报告。最终实现时序以布线报告为准。

> `rtlcheck` 建立的是 elaborate 后的设计，与综合不共存。同时要 rtlcheck 和 synth 时脚本
> 会自动分两趟跑，不需要手工拆命令。

## 判定：读 `rpt/flow_summary.json`

```json
{ "ok": true, "stages_run": ["rtlcheck","synth"],
  "synth": { "wns": 2.890, "whs": 0.147, "lut": 1, "ff": 20, "bram": 1, "dsp": 0, "srl": 0,
             "control_sets": 3, "critical": 0, "error": 0, "waived": ["Critical Warning/NSTD-1#1"] },
  "blocking": [] }
```

- **`ok: false` → 阻断。** 退出码同步：0 通过 / 1 门禁阻断 / 2 用法或环境错误
- `blocking` 列出具体阻断项；`waived` 是**如实呈现但不阻断**的豁免项
- `io_constrained: false` 时 `NSTD-1`/`UCIO-1`（未绑引脚）自动进 `waived` —— 模块级评估时属正常
- `skipped_reports` 列出本机 Vivado 版本不支持而跳过的报告，不当作失败

**推断核查**：设计里有存储器但 `bram=0 && uram=0`、有乘加但 `dsp=0`、有延时线但 `srl=0`
且 `ff` 远超预算 → 推断静默失败，属于要修的问题。规则见
`skills/hdl-coding/references/ug949-rtl-methodology.md` §4。

## 常用选项

| 选项 | 说明 |
|:-----|:-----|
| `-mode ooc` | out-of-context，单模块/CBB 独立评估，不需要完整顶层 |
| `-filelist <f>` | `.f` 清单（支持嵌套），给了就不扫 `-src` |
| `-xdc-file <f>` | 按顺序追加一个约束文件，可重复 |
| `-bus-skew-contract <json>` | 对已声明总线偏斜指标的设计，在布线后核对各约束的实际端点、偏斜和裕量。配置文件键为 `bus_skew_contract` |
| `-define K=V` / `-incdir <dir>` / `-generic K=V` | 宏 / include 路径 / 顶层参数覆盖，可重复 |
| `-directive` / `-impl-directive` | 综合、布局布线策略 |
| `-jobs N` | 并行线程 |
| `-synth-reports full\|quick` | 以 synth 结束时可选快速综合报告。Node 启动器使用 `--synth-reports quick` |
| `-no-phys-opt` | 跳过 `phys_opt_design` |
| `-post-route-phys-opt` | 显式追加布线后优化。默认保留布局后的物理优化，避免每次布线自动重复昂贵的优化 |
| `-max-board-ports N` | 针对指定板级 wrapper 的已签收 I/O 位数预算，elaborate 后超出即停止；OOC 不适用 |
| `-min-synth-wns N / -min-synth-whs N` | 进入实现时应用项目约定的综合后 slack 下限（ns） |
| `-no-fail` | 跑完所有阶段再判定，不中途退出（想一次拿全部报告时用） |

通过自动宿主指定物理边界时，使用 `hdl-host-autogen.cjs --top <模块> --scope ooc --generic P_WIDTH=170`。
多个参数分别传入 `--generic`。工作流 JSON 可填写 `"generics": {"P_WIDTH": 170}`。
原生摘要用 `top`、`mode` 和 `generics` 记录本次展开。省略 scope 时使用 board，省略参数时使用 RTL 默认值。

### 进入实现前的检查

综合后，脚本先读取层次利用率、全设计的时序表与 DRC。脚本进入实现或从 DCP 续跑时执行 `core/engine/scripts/hdl-physical-preflight.cjs`。板级检查使用输入/输出 delay 与引脚 DRC；OOC 只豁免相应的板级 I/O 约束。时序同时记录路径族、逻辑级数、纯逻辑延迟与周期。综合最差 setup 违例超过一个路径周期且纯逻辑延迟已经超过该周期时，先评估结构修改。轻微负的综合估算仍可进入实现，最终时序以同一顶层的布线、完整路由状态和实际资源为准。缺文件、错顶层和阶段不符都返回失败。预检失败会停止后续实现，包括诊断用的 `-no-fail` 调用。

回放已经生成的报告，不启动 Vivado：

```sh
node core/engine/scripts/hdl-physical-preflight.cjs --reports 04_prj/rpt --stage synth --scope board --top top --limit DSP=200 --limit BRAM=100
```

带 `set_bus_skew` 的工程可将所有待签收的约束写入项目内的 JSON 数组，如 `[{"endpoint":"u_fifo/r_w_gray_r_reg","endpoints":4,"requirement_ns":3.125}]`。每个端点名称对应布线报告中唯一一组端点和参考引脚的层次名或寄存器名前缀。原生 Tcl 使用 `-bus-skew-contract`，生成 Host 和独立报告预检使用 `--bus-skew-contract`，工作流参数使用 `busSkewContract`。布线完成及从布线 DCP 续跑时均从当前设计生成 `route_bus_skew.rpt`。签收结果含每组最差裕量、清单与报告的 SHA-256，保存于 `flow_summary.json` 的 `route_preflight.metrics.busSkew`。清单中声明了约束时，空报告、端点数量不符、时限不符或负裕量均阻断该作业。

资源阈值取当前项目签收值。BRAM 使用 36K 等效数（RAMB36 加一半 RAMB18）。独立预检时加 `--require-setup-inventory` 可要求负时序报告附完整归因。比较两版时加 `--previous-reports <基线目录> --retry-family "<路径族或 module:模块名>"`，保持同一顶层、器件、时序约束和阶段。两版都要有完整证据。只比较目标族的最差 slack、负 slack 总和与失败端点数。目标族至少一项改善才允许继续。原生摘要确认零违例时可认定该族已消失。

工作流宿主自动在同一私有状态目录中跨 run ID 和 attempt 核对布线结果。同一工程、顶层、器件、board/OOC、RTL、XDC、工具与时钟下，第三次提交前会重读两次布线的私有报告，追踪第一版最差 setup 路径族。即使第二版的最差路径换了，也要从完整清单确认改善。无改善或缺少完整归因时会返回两个 job ID 和阻塞原因。旧报告可在对应 DCP 上重采。重复查询原 job 可直接取回结果。缺少可核实的布线或时钟报告会中断连续比较。

直接调用 Tcl 时可传入 `-retry-baseline <原布线报告目录> -retry-candidate <上次尝试的布线报告目录> -retry-family "<family>"`，在打开 DCP 和执行新阶段前检查指定的路径族。

## 使用纪律

- **[MUST] 不跑工具不下综合结论。** 没有 `flow_summary.json` 就不许说"资源够用/时序能收敛/CDC 没问题"，
  无 Vivado 环境时明确写"未验证"
- **[MUST] 数字取自 JSON**，不要从 `.rpt` 里人工抄
- **[MUST] 报告落在 `<out>/rpt/`**，`core/engine/scripts/auto-parse-fpga-reports.cjs` 这个
  PostToolUse hook 会自动抓取解析（它扫 `.`、`02_sim/`、`04_prj/` 的下级目录）
- 先 `node core/engine/scripts/eda-detect.cjs --json` 探测工具链再决定能下什么结论

## 与 hdl-coding 的分工

| 场景 | 用哪个 |
|:-----|:-------|
| 写 RTL / TB、命名与红线、推断规则、综合属性 | `hdl-coding` |
| 真跑 Vivado 拿资源/时序/方法学证据 | **本技能** |

`hdl-coding` 的三份 Vivado 参考仍是规则来源，本技能是执行入口：

- `skills/hdl-coding/references/vivado-synthesis-ug901.md` — 可综合子集 / 推断模板 / 综合属性
- `skills/hdl-coding/references/ug949-rtl-methodology.md` — Know What You Infer / 控制集 / Fmax / CDC
- `skills/hdl-coding/references/vivado-tool-flow.md` — report 命令速查与证据纪律

> **本技能是跑 Vivado 的唯一入口。** `hdl-coding` 早期自带的两个 TCL 脚本
> （vivado_rtl_check / vivado_synth_report）是本脚本 `rtlcheck` / `synth` 两阶段的子集，2026-07-27 已删除并
> 全部改指本技能 —— 两套并存必然漂移（改门禁阈值只会改一边）。
> HDL 工作流 Phase 6b 现在也调本脚本。

## 实测记录

Vivado 2023.1.1 (win64)，Artix-7 `xc7a100tcsg324-2`，含 BRAM 推断的测试模块：

| 命令 | 结果 |
|:-----|:-----|
| `-from rtlcheck -to synth` | exit 0，`RESULT: PASS`，BRAM 推断成功（`bram=1`），WNS 2.890ns |
| `-from opt -to route`（读 `post_synth.dcp` 续跑） | exit 0，三阶段全跑，route 后 WNS 2.800ns / WHS 0.081ns / 功耗 0.111W |
综合、布局、布线和 DCP 续跑预检会在各自报告目录生成三份证据。归因范围是每个失败 setup 端点的最差路径，按路径组和终点去重。它只能定位终点所属模块，跨模块路径仍要沿起终点检查。

- `<stage>_setup_endpoints.tsv` 逐项记录路径组、起终点、slack、模块和归因依据。优先用保留层级的原始模块名，真实顶层输出端口由端口对象确认。层级丢失或直接位于顶层时，用原语的源码文件和行号唯一匹配 Verilog/SystemVerilog 模块。缺少来源、同一行跨模块或源码含条件编译、宏展开、包含文件等无法直接判定的情况，源码回退标为 `unresolved`。可保留层级后重新生成证据。
- 封存和读取时均复核 `source` 行号是否唯一落在声明的模块内。该检查依赖 Vivado 提供原语位置，无法从表中还原综合时的宏配置或源码版本。请保留生成网表时的源文件及路径。
- `<stage>_setup_families.tsv` 按模块列出端点数、最差 slack、对应起终点及逻辑与布线延迟占比。分量和与总延迟相差不超过 1 ps 时，按分量和计算占比。两项均须在 0 到 100 之间，合计与 100 的偏差最多为 0.001 个百分点。缺失或不一致的分解记为 `partial`。无违例时两表只有表头。
- `<stage>_setup_coverage.json` 绑定原生时序报告、两张表和用于归因的源文件哈希。`flow_summary.json` 中 `setup_expected`、`setup_enumerated`、`setup_attributed` 分别是原生失败数、枚举数与成功归因数。漏采、未识别或缺失延迟分解记为 `partial` 并阻断完整签收。重复、损坏或过期证据也拒绝。无可解析时序的资源综合标为 `unverified`。归因 `complete` 本身不代表时序通过。
