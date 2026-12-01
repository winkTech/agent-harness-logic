# 整机签收与提前拦截

多模块 HDL DAG 默认检查系统证据。单模块产品用 `systemSignoff: true` 选择同一条路径。资料由对应阶段的工程师生成，签收摘要随原有检查点一起传递。检查器均从本轮插件根运行，工程路径作为独立参数传入。

| 阶段 | 工程师准备的输入 | 检查和失败处理 |
|---|---|---|
| P1a / system-review | `06_doc/hdl-design-profile.json` 的 scope 项及其引用的需求原文 | `--system-phase load` 检查业务边界。签收时在原检查点带上 `checkpoints["system-review"].loadScopeSha256`。后续阶段核对同一边界。 |
| P1b / design-review | `06_doc/hdl-design-profile.json`、`06_doc/simulation-profile.json`、`var/workflow/p3-plan.json` | `hdl-evidence-gate.cjs --system-phase design` 返回三份文件合成的 `system.scopeSha256`。人工续跑在原检查点带上 `checkpoints["design-review"].systemScopeSha256`。签收后改变边界需重新审查。 |
| P3 → P4 | 独立参考向量、原始接收机入口和每个系统场景的可运行测试入口 | `--system-phase vectors` 按完整位宽比对参考值，核对接收机真值依赖及系统测试注册；原有各模块 TB 正反例和定点门禁同时生效。 |
| P4 → P5 | 冻结切片、真实产品实例层次、关键端口绑定、ROM、TB 和短探针 | `--system-phase integration` 核对已签收的路径、字段、测量与依赖，运行日志须含独立成功/反压边沿。失败时停止派发长仿真。 |
| P5 | 同一组输入的完整仿真原生日志和退出记录 | `--system-phase result` 检查原生 fatal、逐项计数、实跑工况、预期终止标记。通过后返回 `system.evidenceSha256`。 |
| P6 / P7 | 全部已登记的系统回归和两项独立审查 | P6 逐项查日志和 P5 摘要。P6、P7 均通过后才派发整机 Vivado。 |
| P6b / P8 | 明确板级或 OOC 范围，保留原始 timing、utilization、DRC、CDC 和相应阶段的报告 | 板级引脚预算可在 elaboration 检查。综合后依据原生报告决定是否进入实现。绑定宿主在私有状态目录写 `attempt-*.json`，分别记录 checkpoint、failed、completed 和 `releaseEligible`。 |

## 签收内容

P1a 在设计 profile 顶层写入 `workload`。下面是四帧组的格式示例，工程的实际速率、时限和窗口由规格确定。

```json
{"workload":{"rateUnit":"samples/cycle","peakRate":8,
  "sustainedRate":{"value":2,"window":"四帧组完整日历，含组间空闲"},
  "maxBurst":{"count":4,"unit":"frames"},
  "latency":{"startEvent":"首个前导 ADC 样本","endEvent":"PSDU 或状态提交","maxCycles":1280000}}}
```

对确实不适用的维度，用 `{"notApplicable":"具体工程理由"}` 说明。长期速率与峰值采用同一单位，计时起点和终点须可区分。

P1b 在 `fieldSources` 中为关键字段登记生产、消费两端，例如 `{field:"fec.tail", producer:{file:"06_doc/fields.json",path:["tx","tail"],sha256:"…"}, consumer:{file:"06_doc/fields.json",path:["rx","tail"],sha256:"…"}}`。生产记录列出 `field, bits, context, availableOn`；消费记录列出 `field, source, bits, context, requires, critical`。位区可以移动，位数、上下文键及可用事件必须相符。没有关键跨模块字段的工程在 `notApplicable.fieldSources` 给出理由。

`hdl-design-profile.json` 的 `checks[]` 每项有唯一 `id` 和 `kind`。用 `scope` 固定峰值、长期负载、突发长度和时延起止事件；用 `probe` 指向器件容量或同配置的算术测量；用 `oracle` 核对接收机入口；用 `vector` 逐点对照独立参考；用 `service` 比较首拍、间隔、背压、拒绝等指标；用 `instance`、`port` 和 `slices` 核验展开层次、字段/组合路径、签收切片及原生报告。各项的上下界和必需集合来自工程规格。未适用的类别在 `notApplicable` 记录工程理由。可运行的参数样例在插件的 `core/engine/scripts/test-hooks/hdl-design-preflight.test.cjs`。

P3 核对反压激励的采样边沿。如果计数器驱动 DUT 的 `ready`，在另一边沿驱动或用非阻塞赋值更新，让记分板与 DUT 在同一上升沿看到同一值。出现读回错位时，记录停顿前后实际握手、地址及完整数据字，与独立参考逐字节比对。带候选页或延迟回收的设计还要核对最长合法长度的最后一笔读回与归还。

跨 Windows 和 WSL 运行时，在仿真器使用的工作目录核验运行向量与参考的摘要，再启动编译。工程可复用已校验的镜像。

仿真规格示例。空闲拍数和门槛在每个工程签收。

```json
{"simulation":{
  "dutTop":"top","topSource":"rtl/top.sv","sourceManifest":"rtl.f",
  "parameters":{"interframe_idle":12},
  "roms":[{"source":"rtl/coeff.mem","staged":"rom/coeff.mem"}],
  "metrics":[{"name":"read_overlap","kind":"transfer","min":1,
    "handshakes":[{"valid":"a.valid","ready":"a.ready"},{"valid":"b.valid","ready":"b.ready"}]},
    {"name":"mismatches","kind":"count","max":0}],
  "probes":["retire_tag_parity"],"successMarker":"FRAME_PASS"
}}
```

在 `var/workflow/simulation-preflight.json` 填入 `parameters, inputs, testbench, workDir, roms`，以及短探针 `smoke` 和长作业 `run` 各自独立的 `{log,exit}`。将真实编译或展开清单、启动脚本、RTL、向量和 TB 纳入 inputs。`hdl-simulation-preflight.cjs --project-root <project> --fingerprint` 给出当前输入摘要。原生测试打印 `HARNESS_INPUTS <sha256>` 和 `HARNESS_PROFILE <参数JSON>`，短测打印 `HARNESS_SAMPLE` 的握手采样、`HARNESS_DIAGNOSTIC` 的各计数、定向探针结果和 `HARNESS_SMOKE_PASS`；长测打印 `HARNESS_METRICS` 及约定的完成标记。每个失败分支也须打印原因和实测值。

对支持撤销、反压和资源复用的接口，P3 将三者相遇的工况列入短探针。在实际生产者已呈现 valid、消费队列已满时，分别注入当前代撤销、同标识旧代撤销，并覆盖撤销与 ready 同拍。沿实际连接核对握手次数、页或槽的归还次数、在途数据的目标代号，以及相邻作业能否继续。检查器按已签收接口确定预期。将探针标识列入 `simulation.probes`，原生计数达到预期后才输出对应通过标记。

P3 在覆盖计划的 `systemEvidence` 中列出工况 ID，在 `var/workflow/system-regression.json` 中用 `{"cases":{"burst":"02_sim/top/tb_burst.sv"}}` 关联实际入口。P6 产物为 `var/workflow/p6/regression.json`，字段包括 `status, modules, compared_points, mismatches, integration_sha256, registry_sha256` 及 `system_runs`。每个 ID 绑定 `{hits,log,sha256,exitCode}`，原生日志须含 `P5_EVIDENCE <摘要>`、`SYSTEM_COVERAGE <id> <hits>`。本地主机作业通过 `HARNESS_P5_DIGEST` 和 `HARNESS_REGISTRY_DIGEST` 接收两项摘要。上游执行 P5 端到端对拍，P6 负责模块及系统覆盖，无需在 P5 再导出全套模块 trace。

公共导出器发生变化时，可用 `vectorExport: {entry, receipt, outputs}` 绑定导出计划、原生重生成日志和各模块实际消费的向量字节。导出结果未验证前，旧回执失效。验证完成后按输出摘要重跑受影响模块。RTL、TB、checker 及其运行时依赖仍计入各自的缓存键。

要签收可发布的板级产品，在设计 profile 里指定 `releaseTarget: {scope:"board", top, part, strictReceipt}`，并在 evidence-review 确认 `strictReleaseSha256`。产品目标可用 `productRelease: true` 显式请求。仅允许进入 P5 的旧回执会在长仿真前被识别。最终发布还需同顶层、同器件且约束完整的原生布线证据与签收版本一致，常规工程回归可单独完成。

整核 OOC 验收使用 `systemSignoff: true` 和 `releaseTarget.scope: "ooc"`。将 `top` 指向已签收的系统仿真 DUT，在严格回执中记录 `scope: "ooc"` 和同版源摘要，并批准该顶层、器件和时钟约束的 OOC route 作业。回归、独立审查与原生布线通过后，工作流输出 `coreOocEligible: true`。板级发布读取 `releaseEligible`。

逐工况的模型、测试数据和辅助脚本可在 `var/workflow/system-regression.json` 用 `dependencies` 登记。例如 `{"cases":{"burst":"check_burst.py"},"dependencies":{"burst":["vectors/b4.mat"]}}`。修改向量或入口会使该批 P6 回执过期。P1a 的工作量签收同时绑定 scope 检查引用的文档内容。

提交 OOC 或板级布线前，宿主也会检查本次编译源对应的 `port` 规则，包括签收的字段拼接和组合直通。切片可以独立执行，其他切片待各自提交时校验。

## 用实验工件回归

在仓库根执行以下命令。运行器从原实验签收回执定位三切片归档。若已移到其他机器，用 `--routes <p4-resume>` 指定新位置。归档只读，专项短仿真在临时目录运行。

```powershell
npm run hdl:replay:wifi -- --archive '<实验目录>/p1b-burst-01'
```

在 Windows x64 上追加 `--vivado '<安装目录>/bin/vivado.bat'`，可用原工程的 `result_commit_bridge.sv` 和 XDC 实跑展开及 DRC，检查含空格工作目录和干净环境下的工具启动。

原始工程可能早于这套签收格式。回放测试用冻结的 TB、VVP、向量和 Vivado 原生报告校验具体问题，并用已知良好工件或单变量短测建立对照。定位到旧 TB 没打印的操作数，仍需用修订后的 TB 重跑该工况。综合阶段的估算也只能用于是否继续实现的决定，最终 WNS/WHS 取自同版布线报告。

两轮 WiFi 实验的回放覆盖如下。数字来自该实验，其他工程使用各自签收的指标。

| 最早判定点 | 归档中的反例 | 通过对照或放行条件 |
|---|---|---|
| 设计审查 | 原 DSP 预算在所查器件目录中命中 0 个型号 | 先固定峰值、长期吞吐、突发长度和计时起止，再以同配置探针验证容量 |
| P3 向量和系统验证方案 | 旧接收模型读 TX payload，72 位 I/Q 的 2,304 个样本中有 2,300 个与参考不符 | IQ-only 接口和修正向量通过；每个必测系统工况须有可运行的入口 |
| P4 首拍与稳态吞吐 | QAM 数值对拍已过 38,941 点，原版三处仍在第 6 点起泡。IFFT 无背压首个 CP 在第 3,135 拍，预算为 2,152 拍 | 同一 TB 实跑修正 QAM 连续 86 拍、258 点；IFFT 修正归档在第 2,112 拍通过 |
| P4 的接口短测与展开 | 旧分配器拒绝 69 次短 W 请求，频域首拍在第 56 拍未就绪，活动实例为标量去交织器，retire 的 last 位接入 tag | 按实例路径、端口表达式及原生短测核对；第 57 拍起、1,152 拍间隔的对照覆盖 365,568 个 bin |
| P5 长仿真提交前 | 错误的 lane 打包、占用数冒充双路真实传输、偶数 tag 丢失服务、ROM 未就位、复合断言缺少实测值 | 用反压和奇偶 tag 做定向短测，核验 25 个 ROM 和断言诊断；原 B4 TB 被拦后长仿真派发数为 0 |
| P5 完成与 P6 签收 | 原 XSim 退出码 0，31,344 bit 无误码后仍出现 fatal；模块回归有 1,300,638 个比较点，缺六个系统工况的运行证据 | 读取原生日志及结束标记，按工况核 P5 摘要和实际命中数；缺项时整机 Vivado 派发数为 0 |
| Vivado 展开与综合后 | 板级综合需要 1,138 个引脚，可用 702 个；63 级路径的纯逻辑延迟已达 16.799 ns | 有端口预算时在展开核对；综合报告阻断后续布局布线。通过 OOC 的切片按其签收范围复用 |
| 再次实现前 | v11 更换优化策略后同一路径族仍失败，WNS、TNS 和失败端点数均无改善 | 先改变有证据支持的假设；最终收敛和板级发布仍需同版本布线报告 |
| 提交或重连作业 | 公共向量导出器改动曾让 21 个模块一起失效，多名代理曾并发提交 Vivado | 宿主监督本机 Vivado 作业并重连在跑任务；在 21 个消费者的受控回归中，3 份输出改变只使 3 个模块失效，公共 checker 改变使 21 个全部失效 |
| 工具报告与产品发布 | v16 的原生利用率为 58 个 DSP；旧两切片清单遗漏 W，P4 回执仅准入 P5 | 分别核对工具版本、原生单位、必需报告、三个切片、严格 HDL 签收和同版板级布线证据 |
| P8 与成本核算 | 原实验留有人工验收汇总，跨卷 token 计数发生回退 | 从宿主回执区分等待、失败、完成和可发布；成本审计缺少连续计数时报告证据不足 |
## 0.1.9 接口和阶段签收格式

资源表可用 `components: {名称: {basis: "estimate" | "slice" | "whole" | "reuse"}}` 标识来源。选择 `reuse` 的每一项必须有同名配置对照。非采样接口可用 `unitsPerSecond` 表示其声明单位的峰值。事务比对计划可加 `minLatencyCycles,maxLatencyCycles`，按参考接单拍和实测交付拍验收区间。

P1a 在 `workload.sampleInterfaces` 逐口列出时钟 Hz、每有效拍的 `complexSamplesPerCycle`（或 `unitsPerBeat` 加 `unit`）和峰值 `samplesPerSecond`。可用 `validEveryCycles` 与 `sustainedPerSecond` 表达周期有效。可反压接口设 `backpressured:true`，没有约定持续率时省略该值；纯事务接口用 `transactionOnly:true, reason`。八相成形输出和一相抽取输出可以同时合法。

P1b 的 probe 读取设备预算时，`limits/used/remaining` 三表的键、单位及目标应一致。混合原语先换算到签收单位，例如 BRAM36 等效为 RAMB36 + RAMB18/2。已知用量但缺器件容量时记录未验证。凡复用历史大项，在 profile 中列 `budgetReuse: [{id,baseline:{file,path,sha256},target:{file,path}}]`。两侧 JSON 的路径选择实际配置对象，包含 `instances` 和影响实现的参数；存储对象含 `depth,width,readPorts,copies,primitive`。物理配置改变先重新估算或测量，再作为新预算提交。

硬截止用 `workload.latency.maxCycles`。设计签收前提供 `scheduleContract:{inputs:["config.json"],cases:{burst:"onTime",overload:"late"}}` 及项目内 `scheduleReceipt` 路径。输入应覆盖到达日历、模型或 RTL 实现和配置。回执为 `{basis:"model"|"rtl",inputs:{路径:SHA256},deadlineCycles,rows:[{scene,frames,late,max_cycles}]}`。每个必测场景有一行。没有硬截止的工程可省略。

P3 在 `var/workflow/p3-plan.json` 为每个签收模块写两个字段。首先是 `observations[模块]` 数组，每项为 `{port,stage,lanes,mode,reference:{file,sha256}}`；固定模式 `mode:"fixed"` 加 `latencyCycles`，事务流使用 `"transaction"`，可选 `maxErrorLsb` 默认 0。独立参考 JSON 含 `{stage,lanes,samples:[{id,cycle,values}]}`。P4 从仿真有效采样导出 `{port,lanes,samples}`，固定模式记录采样拍，支持反压的接口只记录已接收事务。在模块结果 JSON 的 `observations[端口]` 引用实测文件及 SHA-256。各 lane 的值按整数码比较，超出 JS 精确范围时用十进制或十六进制字符串。

其次是 `leafTiming[模块]`。低风险填 `{required:false,reason}`；高风险填 `{required:true,top,part,clock,periodNs,inputs:[RTL、XDC及依赖文件]}`。P4 模块结果包含 `leafTiming:{top,part,inputs:{路径:SHA256},report:{file,sha256}}`。Vivado adapter 读取原生综合或已布线 timing summary 的设计、器件、阶段、时钟、setup/hold 余量和覆盖。风险来自数据通路、反馈、仲裁或反压时分别签收；未取得物理报告时标记 unverified。已有 P3 计划在重新派发 RTL 前补齐这两项，重新封存受影响的计划和回执。

多时钟叶级用 `additionalClocks:{时钟名:周期ns}` 签收其余时钟域。其他工具能产生原生 JSON 时，P3 可在 `nativeJson:{stage,fields}` 中签收物理阶段和字段路径。字段包括 `top,part,stage,clocks,wns,whs,setupTotal,holdTotal,failingSetup,failingHold,noClock,unconstrained`。路径示例为 `wns:["setup","slack_ns"]`。比较器从报告取数，时钟和裕量用 ns。签收全设计的 setup、hold 和无约束端点覆盖；报告缺字段时保留未验证。

事务取点可签收 `minLatencyCycles,maxLatencyCycles`。设置区间时，参考和实测均记录 cycle，按同一事务核验延迟。预算若按子树拆分，可在预算文件列出 `components:{子树:{basis}}`；`estimate` 为估算，`slice` 为切片实测，`whole` 为整核实测，`reuse` 关联同名历史配置评审。
