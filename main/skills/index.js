'use strict';
const loader = require('./loader');
const { SkillRegistry, WorkspaceAgentsLoader, defaultUserSkillsDir } = require('./registry');
const mcpSkills = require('./mcp-skills');

module.exports = {
  ...loader,
  SkillRegistry,
  WorkspaceAgentsLoader,
  McpSkillsClient: mcpSkills.McpSkillsClient,
  SKILLS_EXTENSION: mcpSkills.SKILLS_EXTENSION,
  defaultUserSkillsDir
};
