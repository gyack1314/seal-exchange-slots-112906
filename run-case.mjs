// 本地换锁交接演练入口：
//   node run-case.mjs [资料目录] [案例文件名]
// 默认读取项目内置 inputs/case.json，依次演练事件并输出 JSON 报告：
// 每个事件的处理结果、各箱口实际闭锁、可核实的箱子去向、占用清单、
// 换锁状态、交付建议与矛盾记录（含保留的原始报告）。
import { basename, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadCase } from './src/load-case.mjs';
import { runCase } from './src/lock-exchange.mjs';

const bundled = fileURLToPath(new URL('./inputs/', import.meta.url));

export async function runCaseFile(directory = bundled, name = 'case.json') {
  const data = await loadCase(directory, name);
  return runCase(data).report();
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length > 4) {
      throw new Error('用法：node ' + basename(process.argv[1]) + ' [资料目录] [案例文件名]');
    }
    const report = await runCaseFile(process.argv[2], process.argv[3]);
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
