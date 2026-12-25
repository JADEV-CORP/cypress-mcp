# cypress-mcp plugin

Runs and debugs the Cypress tests of the open project from Claude Code or Codex. It adds the [cypress-mcp](https://github.com/JADEV-CORP/cypress-mcp) server and a skill that tells the agent when to use each tool.

After a run the agent gets, per failure, the file and line, the error, a screenshot and the page as it was. It can then run only what failed, or only the specs that your git changes affect.

You need Node.js 22.12 or later and a project with Cypress 14 or later installed. There is nothing to configure: ask the agent to run `cypress_doctor` to check the setup.

The server runs on your machine and starts the project's own Cypress. It sends nothing anywhere, unless you ask it to record a run to Cypress Cloud.
