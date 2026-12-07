'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Embedded in the bundled CLI. Wrap the already prepared argv, not shell text:
// the supervisor owns the log, but only the original sandbox may run the payload.
function cocodeJobLaunch(prepared, job) {
  if (!job) return prepared;
  const env = { ...prepared.env, COCODE_THREAD_ID: job.thread, CODEXAGENT_ELECTRON: process.execPath };
  delete env.COCODE_GEMINI_BG_CLI;
  if (process.env.COCODE_BG_DIR) env.COCODE_BG_DIR = process.env.COCODE_BG_DIR;
  if (job.control) return { ...prepared, env };
  return {
    ...prepared,
    program: process.execPath,
    args: [process.env.COCODE_GEMINI_BG_CLI, 'run', '--after', String(job.after),
      '--desc', job.description, '--', prepared.program, ...prepared.args],
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' }
  };
}

function once(source, anchor, replacement, file) {
  if (source.split(anchor).length !== 2) throw new Error(`${file}: Gemini shell jobs anchor missing or ambiguous: ${anchor}`);
  return source.replace(anchor, () => replacement);
}

function patchShellJobs(dir) {
  let sessions = 0;
  let launchers = 0;
  for (const file of fs.readdirSync(dir).filter((n) => /^(gemini-|chunk-).*\.js$/.test(n))) {
    const dest = path.join(dir, file);
    const before = fs.readFileSync(dest, 'utf8');
    let src = before;
    if (src.includes('var Session = class') && src.includes('const buildPromptResponse = (stopReason) => (')) {
      sessions++;
      if (!src.includes('this.context.config.cocodeJobThread')) {
        const head = '  async prompt(params) {\n    this.pendingPrompt?.abort();';
        src = once(src, head, `${head}
    this.context.config.cocodeJobThread = params._meta?.cocodeThreadId || this.id;`, file);
      }
    }
    if (src.includes('var ShellToolInvocation = class')) {
      launchers++;
      if (!src.includes('function cocodeJobLaunch(')) {
        const start = src.indexOf('  async execute(options) {', src.indexOf('var ShellToolInvocation = class'));
        const end = src.indexOf('\n  }', start);
        let body = src.slice(start, end);
        // In managed sessions bgjob (not Gemini's detached PID/terminal UI)
        // handles both delayed promotion and an explicit is_background request.
        body = body.replaceAll('this.params.is_background', 'nativeBackground');
        const head = 'const strippedCommand = stripShellWrapper(this.params.command);';
        body = once(body, head, `${head}
    const managed = Boolean(process.env.COCODE_GEMINI_BG_CLI);
    const nativeBackground = !managed && this.params.is_background;
    const roots = managed && /^bgjob\\s/i.test(strippedCommand) ? getCommandRoots(strippedCommand) : [];
    const cocodeJob = managed ? {
      thread: this.context.config.cocodeJobThread || this.context.config.getSessionId(),
      description: (this.params.description || strippedCommand).slice(0, 240),
      control: roots.length === 1 && roots[0].toLowerCase() === "bgjob",
      after: this.params.is_background ? Math.max(1, this.params.delay_ms ?? BACKGROUND_DELAY_MS) / 1000 : Number(process.env.COCODE_AUTO_BG_AFTER) || 120
    } : null;`, file);
        body = once(body, 'const commandToExecute = this.wrapCommandForBackgroundPIDs(',
          'const commandToExecute = managed ? strippedCommand : this.wrapCommandForBackgroundPIDs(', file);
        // The CLI unlinks its PID file when the tool returns, before a handed-off command exits.
        body = once(body, 'if (os32.platform() !== "win32") {', 'if (!managed && !isWindows3) {', file);
        body = once(body, 'originalCommand: strippedCommand,', 'cocodeJob, originalCommand: strippedCommand,', file);
        src = src.slice(0, start) + body + src.slice(end);
        const ret = '    return {\n      program: sandboxedCommand.program,';
        src = once(src, ret, '    return cocodeJobLaunch({\n      program: sandboxedCommand.program,', file);
        src = once(src, '      cleanup: sandboxedCommand.cleanup\n    };',
          '      cleanup: sandboxedCommand.cleanup\n    }, shellExecutionConfig.cocodeJob);', file);
        src = `${cocodeJobLaunch.toString()}\n${src}`;
      }
    }
    if (src !== before) fs.writeFileSync(dest, src);
  }
  if (!sessions || sessions !== launchers) throw new Error(`Gemini shell jobs: incompatible ACP/core bundle (${sessions}/${launchers})`);
}

module.exports = { patchShellJobs, cocodeJobLaunch };
