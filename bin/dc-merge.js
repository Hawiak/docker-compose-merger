#!/usr/bin/env node

const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");

// Get the directory where the package is installed
const packageDir = path.join(__dirname, "..");
const mergeScript = path.join(packageDir, "merge.js");

// Get command line arguments
const args = process.argv.slice(2);

// If no arguments, show help
if (args.length === 0) {
  console.log(`
Docker Compose Merger - Merge multiple Docker Compose files

USAGE:
  dc-merge <config.yml> [command]

ARGUMENTS:
  config.yml    Path to the merge configuration file

COMMANDS:
  up            Run 'docker compose up' after merging
  down          Run 'docker compose down'
  ps            Run 'docker compose ps'
  logs          Run 'docker compose logs'
  
  If no command is provided, only the merge is performed.

EXAMPLES:
  dc-merge config.yml              # Generate merged compose file
  dc-merge config.yml up           # Merge and start services
  dc-merge config.yml up -d        # Merge and start in detached mode
  dc-merge config.yml ps           # Show service status
  dc-merge config.yml logs -f      # Follow logs

OUTPUT:
  - docker-compose.merged.yml      Merged compose file
  - docker-compose.mapping.yml     Service mapping/provenance

For more information, see README.md
`);
  process.exit(0);
}

// Check if merge.js exists
if (!fs.existsSync(mergeScript)) {
  console.error(`Error: merge.js not found at ${mergeScript}`);
  process.exit(1);
}

// Run the merge script with all arguments
const result = spawnSync("node", [mergeScript, ...args], {
  cwd: process.cwd(),
  stdio: "inherit",
});

process.exit(result.status || 0);
