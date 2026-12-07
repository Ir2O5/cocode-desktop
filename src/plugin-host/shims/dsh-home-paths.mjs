// Stand-in for @deepseek-ai/dsh-home-paths. A plugin asks where DSH keeps its
// home; inside CoCode's sandbox the only home it may read is its own data
// folder, which runner.mjs already sets as HOME.
import { homedir } from 'node:os'
import path from 'node:path'

export function resolveDshHome() {
  return process.env.DSH_HOME || path.join(homedir(), '.dsh')
}

export function dshHome() {
  return resolveDshHome()
}

export default { resolveDshHome, dshHome }
