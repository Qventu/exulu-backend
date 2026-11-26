#!/usr/bin/env node
/**
 * Postinstall script for @exulu/backend
 *
 * Automatically sets up the Python environment when the package is installed.
 * Can be skipped by setting SKIP_PYTHON_SETUP=1 environment variable.
 */

const { exec } = require('child_process');
const { promisify } = require('util');
const { existsSync, rmSync } = require('fs');
const { resolve, join } = require('path');

const execAsync = promisify(exec);

// ANSI color codes
const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  red: '\x1b[31m',
};

/**
 * Check if we should skip Python setup
 */
function shouldSkipSetup() {
  // Skip if environment variable is set
  if (process.env.SKIP_PYTHON_SETUP === '1' || process.env.SKIP_PYTHON_SETUP === 'true') {
    return true;
  }

  // Skip in CI environments by default (unless explicitly enabled)
  if (process.env.CI && !process.env.SETUP_PYTHON_IN_CI) {
    return true;
  }

  return false;
}

/**
 * Check if Python environment already exists
 */
function pythonEnvironmentExists() {
  const venvPath = resolve(__dirname, '..', 'ee/python/.venv');
  const pythonPath = join(venvPath, 'bin', 'python');
  return existsSync(venvPath) && existsSync(pythonPath);
}

/**
 * Run the Python setup script
 */
async function setupPythonEnvironment() {
  const setupScriptPath = resolve(__dirname, '..', 'ee/python/setup.sh');

  if (!existsSync(setupScriptPath)) {
    console.error(`${colors.red}✗${colors.reset} Setup script not found: ${setupScriptPath}`);
    return false;
  }

  try {
    console.log(`${colors.blue}Running Python environment setup...${colors.reset}`);
    console.log('');

    const { stdout, stderr } = await execAsync(`bash "${setupScriptPath}"`, {
      cwd: resolve(__dirname, '..'),
      timeout: 1800000, // 30 minutes
      maxBuffer: 10 * 1024 * 1024,
    });

    // Show output
    if (stdout) console.log(stdout);
    if (stderr) console.error(stderr);

    return true;
  } catch (error) {
    console.error(`${colors.red}✗${colors.reset} Python setup failed:`, error.message);
    if (error.stdout) console.log(error.stdout);
    if (error.stderr) console.error(error.stderr);
    return false;
  }
}

/**
 * Remove node-liblzma (LGPL-3.0) from the installed tree.
 *
 * It arrives as an OPTIONAL dependency of just-bash, which reaches us through
 * bash-tool. just-bash is the only dependent. It is loaded lazily, by a dynamic
 * import inside a try/catch, and only when a shell command uses xz compression;
 * with it absent that path throws its own "xz compression requires
 * node-liblzma" error and every other command is unaffected.
 *
 * Why not `npm install --omit=optional`: that flag is all-or-nothing, and 24 of
 * the 91 runtime optional packages are the `@img/sharp-*` platform binaries.
 * Omitting them leaves sharp unable to load, which breaks document processing.
 * So the removal has to be targeted at this one package.
 *
 * Set EXULU_KEEP_NODE_LIBLZMA=true to keep it — for example if you want xz
 * support and have satisfied yourself about LGPL-3.0 in your deployment.
 *
 * Best-effort by design: it walks up from this package looking for the hoisted
 * copy, and silently does nothing if the layout differs (pnpm, yarn PnP) or the
 * directory is not writable. Never fails the install.
 */
function removeNodeLiblzma() {
  if (String(process.env.EXULU_KEEP_NODE_LIBLZMA).toLowerCase() === 'true') {
    console.log(`${colors.yellow}⊘${colors.reset} Keeping node-liblzma (EXULU_KEEP_NODE_LIBLZMA=true) — LGPL-3.0`);
    return;
  }

  // Walk up from this package looking for a hoisted node_modules/node-liblzma.
  let dir = resolve(__dirname, '..');
  for (let depth = 0; depth < 6; depth++) {
    const candidate = join(dir, 'node_modules', 'node-liblzma');
    if (existsSync(candidate)) {
      try {
        rmSync(candidate, { recursive: true, force: true });
        console.log(`${colors.green}✓${colors.reset} Removed node-liblzma (LGPL-3.0; optional, xz compression only)`);
      } catch (err) {
        console.log(`${colors.yellow}!${colors.reset} Could not remove node-liblzma (LGPL-3.0): ${err.message}`);
        console.log('  Remove it manually, or set EXULU_KEEP_NODE_LIBLZMA=true to keep it deliberately.');
      }
      return;
    }
    const parent = resolve(dir, '..');
    if (parent === dir) break;
    dir = parent;
  }
}

/**
 * Main postinstall function
 */
async function main() {
  console.log('');
  console.log(`${colors.blue}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`);
  console.log(`${colors.blue}  @exulu/backend - Post-install Setup${colors.reset}`);
  console.log(`${colors.blue}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`);
  console.log('');

  // Runs before the Python setup and before any early return below, so it
  // happens even when SKIP_PYTHON_SETUP=1 or the venv already exists.
  removeNodeLiblzma();

  // Check if we should skip setup
  if (shouldSkipSetup()) {
    console.log(`${colors.yellow}⊘${colors.reset} Skipping Python setup (SKIP_PYTHON_SETUP=1)`);
    console.log('');
    console.log('To set up Python later, run:');
    console.log(`  ${colors.green}npx @exulu/backend setup-python${colors.reset}`);
    console.log('  or in your code:');
    console.log(`  ${colors.green}import { setupPythonEnvironment } from '@exulu/backend';${colors.reset}`);
    console.log(`  ${colors.green}await setupPythonEnvironment();${colors.reset}`);
    console.log('');
    return;
  }

  // We deliberately do NOT skip running setup.sh just because the venv
  // directory and a `python` binary already exist (pythonEnvironmentExists()
  // only checks that much, not that requirements.txt is fully installed).
  // ee/python/setup.sh is itself idempotent — it only skips *recreating* the
  // venv, never skips `pip install -r requirements.txt` — so always invoking
  // it is cheap when nothing is missing (a few seconds) and is the only way
  // to guarantee a venv created before a new requirement was added (e.g.
  // python-docx, 2026-09-11) actually gets it installed. This used to return
  // early here whenever the venv folder was merely present, which silently
  // left newly-added dependencies uninstalled across any install that reused
  // an older venv — see the docx-manipulation skill incident on dx-algi,
  // 2026-09-21.
  if (pythonEnvironmentExists()) {
    console.log(`${colors.blue}ℹ${colors.reset} Python environment directory already exists — verifying and installing any missing dependencies...`);
    console.log('');
  }

  // Run setup
  const success = await setupPythonEnvironment();

  if (success) {
    console.log('');
    console.log(`${colors.green}✓${colors.reset} Python environment ready!`);
    console.log('');
  } else {
    console.log('');
    console.log(`${colors.yellow}!${colors.reset} Python setup failed or was skipped`);
    console.log('');
    console.log('This is not critical - you can set up Python later by running:');
    console.log(`  ${colors.green}import { setupPythonEnvironment } from '@exulu/backend';${colors.reset}`);
    console.log(`  ${colors.green}await setupPythonEnvironment();${colors.reset}`);
    console.log('');
    console.log('Requirements:');
    console.log('  - Python 3.10 or higher');
    console.log('  - pip package manager');
    console.log('');
  }

  console.log(`${colors.blue}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`);
  console.log('');
}

// Run postinstall
main().catch((error) => {
  console.error('Postinstall error:', error);
  // Don't exit with error code - postinstall failures shouldn't block npm install
  process.exit(0);
});
