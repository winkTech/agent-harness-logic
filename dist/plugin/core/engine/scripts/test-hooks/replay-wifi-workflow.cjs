#!/usr/bin/env node
'use strict';

// Replay the two archived OFDM investigations without launching a full PHY simulation or implementation.
const fs = require('node:fs');
const path = require('node:path');
const {parseArgs} = require('node:util');
const {spawnSync} = require('node:child_process');

function main() {
  const {values} = parseArgs({options:{archive:{type:'string'},routes:{type:'string'},vivado:{type:'string'},help:{type:'boolean'}}});
  const usage = 'npm run hdl:replay:wifi -- --archive <p1b-burst-01> [--routes <p4-resume>] [--vivado <vivado.bat>]';
  if (values.help) { console.log(usage); return 0; }
  if (!values.archive) throw Error(usage);
  const archive = fs.realpathSync(values.archive);
  const project = fs.realpathSync(path.join(archive,'project'));
  const receipt = JSON.parse(fs.readFileSync(path.join(archive,'native-p4-interface-release.json'),'utf8').replace(/^\uFEFF/,''));
  const candidate = receipt.candidate_set?.file || Object.values(receipt).find(v =>
    typeof v?.file === 'string' && path.basename(v.file).includes('candidate-set'))?.file;
  const routes = values.routes || (candidate && path.resolve(path.dirname(candidate),'..'));
  if (!routes || !fs.existsSync(routes)) throw Error('Supply --routes <p4-resume> for the original three OOC route reports');
  const env = {...process.env,HDL_WIFI_AUDIT:archive,HDL_WIFI_ROUTE_ARCHIVE:fs.realpathSync(routes),
    HARNESS_WIFI_AUDIT_PROJECT:project,HARNESS_FPGA_EXPERIMENT:project};
  const suites = ['hdl-design-preflight','hdl-simulation-preflight','hdl-physical-preflight','hdl-system-signoff',
    'hdl-route-retries','hdl-vector-export','workflow-token-audit'];
  if (values.vivado) {
    if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('--vivado replays the original Windows x64 launcher');
    env.HDL_VIVADO_BIN = fs.realpathSync(values.vivado);
    suites.push('hdl-vivado-launcher');
  }
  for (const args of [['--test',...suites.map(s=>path.join(__dirname,s+'.test.cjs'))],[path.join(__dirname,'workflow-scenario-eval.cjs')]]) {
    const child = spawnSync(process.execPath,args,{stdio:'inherit',env,windowsHide:true});
    if (child.error) throw child.error;
    if (child.status !== 0) return child.status ?? 1;
  }
  return 0;
}
try { process.exitCode = main(); } catch (err) { console.error(err.message); process.exitCode = 2; }
