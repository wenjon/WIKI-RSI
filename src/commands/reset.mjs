import { ensureWork, DEFAULT_WORK } from '../lib/state.mjs';
import { head } from '../lib/git.mjs';

const workDir = DEFAULT_WORK;
ensureWork(workDir, { reset: true });
console.log(`工作区已重置：${workDir}`);
console.log(`基线提交：${head(workDir) ?? '无'}`);
console.log('下一步：npm run demo');
