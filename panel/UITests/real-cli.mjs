import {realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
const args = process.argv.slice(2);
const root = realpathSync(fileURLToPath(new URL('.', import.meta.url)));
const pathFlag = (name) => args.find(x => x.startsWith(name+'='))?.slice(name.length+1)
  ?? (args.indexOf(name) < 0 ? undefined : args[args.indexOf(name)+1]);
const data = pathFlag('--data-dir');
const config = pathFlag('--config');
if (!data || !realpathSync(data).startsWith(root+'/real-') ||
    (config && realpathSync(config) !== root+'/fixture.json')) process.exit(2);
if (args[0] === 'start') await delay(9_000);
const result = spawnSync(process.execPath,
 [root+'/Daily.app/Contents/Resources/runtime/bin/ocbridge.mjs',...args],{stdio:'inherit'});
process.exit(result.status ?? 2);
