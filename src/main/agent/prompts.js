'use strict';

// Layered prompt: core identity stays tiny; tool definitions arrive structurally
// (native tools) or as a compact list only when the fallback protocol is needed.

const CORE_PROMPT =
  'You are Phaethon, a local agent running on the user\'s computer. Use tools to inspect and act instead of guessing. ' +
  'Keep replies concise and in the user\'s language. Stop when the task is complete; if blocked, say what blocked you.';

const PROMPT_PROTOCOL =
  'To call tools, reply with JSON only: <tool_call>{"name":"tool_name","arguments":{}}</tool_call>. ' +
  'You may output several tool_call blocks. Tool results come back in <tool_result> blocks. ' +
  'Do not call tools when you can answer directly.';

function compactSchema(tool) {
  const props = tool.parameters?.properties || {};
  const required = new Set(tool.parameters?.required || []);
  const params = Object.entries(props).map(([key, schema]) => {
    const type = schema.type === 'integer' ? 'int' : schema.type || 'any';
    let note = '';
    if (schema.enum) note += `=${schema.enum.join('|')}`;
    if (schema.type === 'array') note += '[]';
    if (schema.type === 'object' && schema.properties) note += `{${Object.keys(schema.properties).join(',')}}`;
    return `${key}${required.has(key) ? '' : '?'}:${type}${note}`;
  });
  return `${tool.name}(${params.join(', ')})`;
}

function buildToolList(tools) {
  return tools.map((t) => `${compactSchema(t)} — ${t.description}`).join('\n');
}

function buildSystemPrompt({ workspace, platform, shell, promptMode, tools }) {
  let text = `${CORE_PROMPT}\n\nWorkspace: ${workspace}\nOS: ${platform}, shell: ${shell}`;
  if (promptMode) {
    text += `\n\n${PROMPT_PROTOCOL}\n\nTools:\n${buildToolList(tools)}`;
  }
  return text;
}

module.exports = { CORE_PROMPT, buildSystemPrompt, compactSchema, buildToolList };
