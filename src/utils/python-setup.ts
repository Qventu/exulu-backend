/**
 * Python Environment Setup Utility
 *
 * Provides functions to set up and validate the Python environment for Exulu backend.
 * This can be called manually by package consumers or run automatically on install.
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import { resolve, join, dirname } from 'path';
import { existsSync, readFileSync } from 'fs';
import { fileURLToPath } from 'url';

const execAsync = promisify(exec);

/**
 * Get the package root directory (where this package is installed).
 *
 * Walks up from the current file until it finds a package.json with
 * name === "@exulu/backend". Works in dev (src/), built dist/, and via
 * npm link. Exported so other boot-time code (e.g., the LiteLLM supervisor
 * in src/exulu/app/index.ts) can find the package root without repeating
 * the same walk.
 */
export function getPackageRoot(): string {
  // In ESM, we need to use import.meta.url
  const currentFile = fileURLToPath(import.meta.url);
  let currentDir = dirname(currentFile);

  // Walk up the directory tree to find package.json
  // This handles both development (src/) and production (dist/) scenarios
  // as well as symlinked packages (npm link)
  let attempts = 0;
  const maxAttempts = 10;

  while (attempts < maxAttempts) {
    const packageJsonPath = join(currentDir, 'package.json');

    if (existsSync(packageJsonPath)) {
      // Verify this is the @exulu/backend package
      try {
        const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8'));
        if (packageJson.name === '@exulu/backend') {
          return currentDir;
        }
      } catch {
        // Invalid package.json, continue searching
      }
    }

    // Go up one directory
    const parentDir = resolve(currentDir, '..');
    if (parentDir === currentDir) {
      // Reached filesystem root
      break;
    }
    currentDir = parentDir;
    attempts++;
  }

  // Fallback: assume 2 levels up (dist/utils -> dist -> root or src/utils -> src -> root)
  const fallback = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  return fallback;
}

/**
 * Options for Python environment setup
 */
export interface PythonSetupOptions {
  /**
   * Package root directory (where @exulu/backend is installed)
   * @default Auto-detected from package location
   */
  packageRoot?: string;

  /**
   * Whether to force reinstall even if environment exists
   * @default false
   */
  force?: boolean;

  /**
   * Whether to show verbose output
   * @default false
   */
  verbose?: boolean;

  /**
   * Timeout for setup process in milliseconds
   * @default 600000 (10 minutes)
   */
  timeout?: number;
}

/**
 * Result of Python environment setup
 */
export interface PythonSetupResult {
  /** Whether setup was successful */
  success: boolean;

  /** Message describing the result */
  message: string;

  /** Whether the environment already existed */
  alreadyExists: boolean;

  /** Python version installed */
  pythonVersion?: string;

  /** Full output from setup script */
  output?: string;
}

/**
 * Get the path to the Python setup script
 */
function getSetupScriptPath(packageRoot: string): string {
  return resolve(packageRoot, 'ee/python/setup.sh');
}

/**
 * Get the path to the Python virtual environment
 */
function getVenvPath(packageRoot: string): string {
  return resolve(packageRoot, 'ee/python/.venv');
}

/**
 * Check if Python environment is already set up
 * Note: This only checks if the venv exists, not if packages are installed.
 * Use validatePythonEnvironment() for a more thorough check.
 */
/**
 * Absolute path of the @exulu/backend Python venv when it is set up, else undefined.
 * Skill scripts run in the session sandbox expect this venv's packages (python-docx …).
 */
export function getPythonVenvPath(packageRoot?: string): string | undefined {
  const root = packageRoot ?? getPackageRoot();
  return isPythonEnvironmentSetup(root) ? getVenvPath(root) : undefined;
}

export function isPythonEnvironmentSetup(packageRoot?: string): boolean {
  const root = packageRoot ?? getPackageRoot();
  const venvPath = getVenvPath(root);
  const pythonPath = join(venvPath, 'bin', 'python');

  return existsSync(venvPath) && existsSync(pythonPath);
}

/**
 * Set up the Python environment by running the setup script
 *
 * @param options - Setup configuration options
 * @returns Result of the setup operation
 *
 * @example
 * ```typescript
 * import { setupPythonEnvironment } from '@exulu/backend';
 *
 * // Basic usage
 * const result = await setupPythonEnvironment();
 * if (result.success) {
 *   console.log('Python environment ready!');
 * }
 *
 * // With options
 * const result = await setupPythonEnvironment({
 *   force: true,
 *   verbose: true
 * });
 * ```
 */
export async function setupPythonEnvironment(
  options: PythonSetupOptions = {}
): Promise<PythonSetupResult> {
  const {
    packageRoot = getPackageRoot(),
    force = false,
    verbose = false,
    timeout = 1800000, // 30 minutes
  } = options;

  // We deliberately do NOT return early just because the venv directory and a
  // `python` binary already exist (isPythonEnvironmentSetup only checks that
  // much, not that the packages inside are complete). ee/python/setup.sh is
  // itself idempotent — it only skips *recreating* the venv, never skips
  // `pip install -r requirements.txt` — so always invoking it is cheap when
  // nothing is missing (a few seconds) and is the only way to guarantee a
  // venv created before a new requirement was added (e.g. python-docx,
  // 2026-09-11) actually gets it installed. A prior version of this function
  // skipped the script entirely whenever the venv folder was merely present,
  // which silently left newly-added dependencies uninstalled indefinitely
  // across deploys that reused an older venv — see the docx-manipulation
  // skill incident on dx-algi, 2026-09-21.
  const alreadyExisted = isPythonEnvironmentSetup(packageRoot);
  if (verbose) {
    console.log(
      alreadyExisted
        ? 'Python environment already exists — verifying and installing any missing dependencies...'
        : 'Setting up Python environment...',
    );
  }

  // Find setup script
  const setupScriptPath = getSetupScriptPath(packageRoot);

  if (!existsSync(setupScriptPath)) {
    return {
      success: false,
      message: `Setup script not found at: ${setupScriptPath}`,
      alreadyExists: false,
    };
  }

  // Run setup script
  try {
    const { stdout, stderr } = await execAsync(`bash "${setupScriptPath}"`, {
      cwd: packageRoot,
      timeout,
      env: {
        ...process.env,
        // Ensure script can write to the directory
        PYTHONDONTWRITEBYTECODE: '1',
      },
      maxBuffer: 10 * 1024 * 1024, // 10MB buffer
    });

    const output = stdout + stderr;

    // Extract Python version from output
    const versionMatch = output.match(/Python (\d+\.\d+\.\d+)/);
    const pythonVersion = versionMatch ? versionMatch[1] : undefined;

    if (verbose) {
      console.log(output);
    }

    return {
      success: true,
      message: alreadyExisted
        ? 'Python environment verified (dependencies were already installed or have been updated)'
        : 'Python environment set up successfully',
      alreadyExists: alreadyExisted,
      pythonVersion,
      output,
    };
  } catch (error: any) {
    const errorOutput = error.stdout + error.stderr;

    return {
      success: false,
      message: `Setup failed: ${error.message}`,
      alreadyExists: alreadyExisted,
      output: errorOutput,
    };
  }
}

/**
 * Get helpful setup instructions for users
 */
export function getPythonSetupInstructions(): string {
  return `
Python environment not set up. Please run one of the following commands:

Option 1 (Automatic):
  import { setupPythonEnvironment } from '@exulu/backend';
  await setupPythonEnvironment();

Option 2 (Manual - for package consumers):
  npx @exulu/backend setup-python

Option 3 (Manual - for contributors):
  npm run python:setup

These commands will automatically create a Python virtual environment (.venv)
in the @exulu/backend package and install all required dependencies.

Requirements:
  - Python 3.10 or higher must be installed
  - pip must be available
  - venv module must be available (for creating virtual environments)

If Python dependencies are not installed, install them first, then run one of the commands above:
  - macOS: brew install python@3.12
  - Ubuntu/Debian: sudo apt-get install python3.12 python3-pip python3-venv
  - Alpine Linux: apk add python3 py3-pip python3-dev
  - Windows: Download from https://www.python.org/downloads/

Note: In Docker containers, ensure you install all three components:
  Ubuntu/Debian: apt-get install -y python3 python3-pip python3-venv
  Alpine: apk add python3 py3-pip python3-dev
`.trim();
}

/**
 * Validate Python environment and provide helpful error messages
 *
 * @param packageRoot - Package root directory
 * @param checkPackages - Whether to verify critical packages are installed
 * @returns Object with validation status and message
 */
export async function validatePythonEnvironment(
  packageRoot?: string,
  checkPackages: boolean = true
): Promise<{
  valid: boolean;
  message: string;
}> {
  const root = packageRoot ?? getPackageRoot();
  const venvPath = getVenvPath(root);
  const pythonPath = join(venvPath, 'bin', 'python');

  // Check if virtual environment exists
  if (!existsSync(venvPath)) {
    return {
      valid: false,
      message: getPythonSetupInstructions(),
    };
  }

  // Check if Python executable exists
  if (!existsSync(pythonPath)) {
    return {
      valid: false,
      message: 'Python virtual environment is corrupted. Please run:\n' +
               '  await setupPythonEnvironment({ force: true })',
    };
  }

  // Verify Python can execute
  try {
    await execAsync(`"${pythonPath}" --version`, { cwd: root });
  } catch {
    return {
      valid: false,
      message: 'Python executable is not working. Please run:\n' +
               '  await setupPythonEnvironment({ force: true })',
    };
  }

  // Verify critical packages are installed if requested
  if (checkPackages) {
    const criticalPackages = ['pypdf', 'transformers', 'docx'];
    const missingPackages: string[] = [];

    for (const pkg of criticalPackages) {
      try {
        // Try to import the package
        await execAsync(`"${pythonPath}" -c "import ${pkg}"`, {
          cwd: root,
          timeout: 10000 // 10 second timeout per import check
        });
      } catch {
        missingPackages.push(pkg);
      }
    }

    if (missingPackages.length > 0) {
      return {
        valid: false,
        message: `Python environment exists but required packages are not installed: ${missingPackages.join(', ')}\n\n` +
                 'This usually happens when:\n' +
                 '1. The .venv folder was copied but dependencies were not installed\n' +
                 '2. The package was installed via npm but setup script was not run\n\n' +
                 'Please run:\n' +
                 '  await setupPythonEnvironment({ force: true })\n\n' +
                 'Or manually run the setup script:\n' +
                 '  bash ' + getSetupScriptPath(root),
      };
    }
  }

  return {
    valid: true,
    message: 'Python environment is valid',
  };
}
