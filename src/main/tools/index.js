'use strict';
const { filesTools } = require('./files');
const { shellTools, ShellManager } = require('./shell');
const { buildWebTools } = require('./web');
const { systemTools } = require('./system');
const { ToolRegistry } = require('./registry');

function createRegistry({ pm, config, shellManager }) {
  const registry = new ToolRegistry();
  const all = [
    ...filesTools(pm),
    ...shellTools(pm, shellManager),
    ...buildWebTools(config, pm),
    ...systemTools(),
  ];
  for (const tool of all) {
    if (tool.group === 'shell') {
      const orig = tool.enabled;
      tool.enabled = () => config().tools.shell !== false && (!orig || orig());
    }
    registry.register(tool);
  }
  return registry;
}

module.exports = { createRegistry, ShellManager };
