'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { CHILD_INSTRUCTIONS } = require('../subagent-contract.cjs');
const MARK = '/* cocode-subagent-context-v1 */';
const PROMPT_HEAD = '  async buildSystemPrompt(inputs) {\n    const { promptConfig } = this.definition;';
const PROMPT_CHECK = '    if (!promptConfig.systemPrompt) {\n      return "";\n    }';
const PROMPT_LINE = '    let finalPrompt = templateString(promptConfig.systemPrompt, inputs);';

function patchSubagentContext(dir, { required = true } = {}) {
  let identities = 0;
  let approvals = 0;
  let changed = 0;
  for (const name of fs.readdirSync(dir).filter((f) => /^(chunk-|gemini-).*\.js$/.test(f))) {
    const file = path.join(dir, name);
    let source = fs.readFileSync(file, 'utf8');
    const original = source;
    if (source.includes(PROMPT_HEAD)) {
      identities++;
      if (!source.includes(`${MARK} /* identity */`)) {
        if (!source.includes(PROMPT_CHECK) || !source.includes(PROMPT_LINE)) throw new Error(`${name}: sub-agent identity anchor changed`);
        source = source.replace(PROMPT_CHECK, '')
          .replace(PROMPT_LINE, `    ${MARK} /* identity */
    let finalPrompt = ${JSON.stringify(CHILD_INSTRUCTIONS)};
    finalPrompt += "\\n\\nRuntime identity: child " + JSON.stringify(this.agentId) + "; parent " + JSON.stringify(this.context.parentSessionId || this.context.promptId) + "; role " + JSON.stringify(this.definition.name) + ".";
    if (promptConfig.systemPrompt) finalPrompt += "\\n\\n" + templateString(promptConfig.systemPrompt, inputs);`);
        source = source.replace('const systemInstruction = promptConfig.systemPrompt ? await this.buildSystemPrompt(inputs) : void 0;',
          'const systemInstruction = await this.buildSystemPrompt(inputs);');
      }
    }
    if (source.includes('// packages/cli/src/acp/acpSession.ts')
      && source.includes('  handleToolConfirmationRequest = async (request) => {')) {
      approvals++;
      if (!source.includes(`${MARK} /* approval */`)) {
        // The CLI ships readable enums in one variant and inline string enums
        // in the other two. Preserve the expressions from that exact handler.
        const match = /      await messageBus\.publish\(\{\n        type: (.+),\n        correlationId: request\.correlationId,\n        confirmed: result\.decision === (.+),\n        requiresUserConfirmation: result\.decision === (.+)\n      \}\);/.exec(source);
        if (!match) throw new Error(`${name}: sub-agent permission anchor changed`);
        const anchor = match[0];
        source = source.replace(anchor, `      ${MARK} /* approval */
      if (request.subagent && result.decision === ${match[3]}) {
        const invocation = tool.build(request.toolCall.args || {});
        const reply = await this.connection.requestPermission({
          sessionId: this.id,
          _meta: { cocodeSubagent: request.subagent },
          options: [
            { optionId: "cocode-allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "cocode-deny", name: "Deny", kind: "reject_once" }
          ],
          toolCall: {
            toolCallId: request.correlationId,
            title: invocation.getDescription(),
            kind: toAcpToolKind(tool.kind),
            rawInput: request.toolCall.args || {},
            locations: invocation.toolLocations()
          }
        });
        await messageBus.publish({
          type: ${match[1]},
          correlationId: request.correlationId,
          confirmed: reply.outcome?.outcome === "selected" && reply.outcome.optionId === "cocode-allow-once",
          requiresUserConfirmation: false
        });
        return;
      }
${anchor}`);
      }
    }
    if (source !== original) {
      fs.writeFileSync(file, source);
      changed++;
    }
  }
  if (required && (!identities || !approvals)) throw new Error('Gemini 子智能体身份或审批入口不兼容，请更新内置引擎。');
  return changed;
}

module.exports = { patchSubagentContext, MARK };
