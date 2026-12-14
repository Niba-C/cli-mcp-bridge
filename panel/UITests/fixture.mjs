import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [command, operation] = process.argv.slice(2);
const dataPath = process.argv.find(arg => arg.startsWith('--data-dir='))?.slice('--data-dir='.length)
  ?? process.argv[process.argv.indexOf('--data-dir') + 1];
const dataDir = realpathSync(dataPath);
if (!dataDir.startsWith('/private/tmp/zcode-native-panel.')) process.exit(2);
const lock = join(dataDir, 'started');
const args = process.argv.slice(2);
const configFile = args[args.indexOf('--config') + 1];
if (command === 'start') {
  await delay(10000);
  writeFileSync(lock, '');
  console.log('临时服务已启动');
} else if (command === 'status') {
  const failsAfterFirstRead = existsSync(join(dataDir, 'fail-status'));
  const previousRead = join(dataDir, 'status-read');
  const failsFirstRead = existsSync(join(dataDir, 'fail-initial-status'));
  if (failsFirstRead) await delay(5000);
  if (failsFirstRead || (failsAfterFirstRead && existsSync(previousRead))) {
    console.log(JSON.stringify({error:{message:'测试状态读取失败'}}));
    process.exitCode = 4;
  } else {
    if (failsAfterFirstRead) writeFileSync(previousRead, '');
    const running = existsSync(lock);
    console.log(JSON.stringify({
      state: running ? 'running' : 'stopped', dataDir, configFile,
      backends: [], warnings: [], serviceEpoch: running ? 1 : null, activeRunIds: [], pendingApprovals: 0
    }));
  }
} else if (command === 'operator' && operation === 'approvals') {
  console.log(JSON.stringify({approvals:[]}));
} else if (command === 'operator' && operation === 'operations') {
  console.log(JSON.stringify({operations:[],total:0}));
} else if (command === 'workspace') {
  console.log(JSON.stringify({workspaces:[]}));
} else {
  console.log(JSON.stringify({workspaces:[], approvals:[], operations:[], total:0}));
}
