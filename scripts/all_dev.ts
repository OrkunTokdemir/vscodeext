// Copyright (C) 2024 The Qt Company Ltd.
// SPDX-License-Identifier: LicenseRef-Qt-Commercial OR LGPL-3.0-only

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { exec, execFileSync, execSync } from 'child_process';
import { program } from 'commander';

const extensionRoot = path.resolve(__dirname, '../');
const extensions = [
  'qt-core',
  'qt-cpp',
  'qt-qml',
  'qt-ui',
  'qt-python',
  'qt-csharp'
];
// Holds the stamps of the build steps. Git ignores it, so a clean removes the
// stamps together with the build outputs.
const stampDir = path.join(extensionRoot, '.cache', 'all_dev');
const maxOutputSize = 64 * 1024 * 1024;
// Set by --force. The steps of this run then ignore their stamps.
let force = false;

interface Step {
  // The script in the root package.json that runs the step.
  script: string;
  // Lists the files that the step reads, relative to the repository root.
  inputs: () => string[];
  // What the step creates. The step runs again when one of them is missing.
  outputs: string[];
}

interface PendingStep {
  step: Step;
  // The fingerprint of the inputs before the step runs.
  key: string;
}

interface Manifest {
  name: string;
  publisher: string;
  version: string;
}

function runScripts(scripts: string[]) {
  const [first, ...rest] = scripts;
  if (first === undefined) {
    return;
  }
  const command =
    rest.length === 0
      ? `npm run ${first}`
      : `concurrently ${scripts.map((script) => `"npm run ${script}"`).join(' ')}`;
  execSync(command, { cwd: extensionRoot, stdio: 'inherit' });
}

// Directories that the ci:<name> script installs.
function installDirs(name: string): string[] {
  const dirs = name === 'qt-core' ? ['qt-core', 'qt-core/webview-ui'] : [name];
  return dirs.map((dir) => path.join(extensionRoot, dir));
}

// Identifies what `npm ci` would install in the given directory.
function installFingerprint(dir: string): string {
  const hash = crypto.createHash('sha256');
  for (const file of ['package.json', 'package-lock.json']) {
    hash.update(fs.readFileSync(path.join(dir, file)));
  }
  return hash.digest('hex');
}

function installStamp(dir: string): string {
  return path.join(dir, 'node_modules', '.install-stamp');
}

function isInstalled(dir: string): boolean {
  const stamp = installStamp(dir);
  return (
    fs.existsSync(stamp) &&
    fs.readFileSync(stamp, 'utf-8') === installFingerprint(dir)
  );
}

// Runs ci:<name> for the packages whose node_modules do not match their
// package files. A clean that keeps node_modules, like
// `git clean -ffdx -e node_modules`, makes the next run skip the installs.
function installPackages(names: string[]) {
  const outdated = names.filter(
    (name) => !installDirs(name).every(isInstalled)
  );
  const skipped = names.filter((name) => !outdated.includes(name));
  if (skipped.length > 0) {
    console.log(`Packages are up to date, skip install: ${skipped.join(', ')}`);
  }
  runScripts(outdated.map((name) => `ci:${name}`));
  for (const dir of outdated.flatMap(installDirs)) {
    fs.writeFileSync(installStamp(dir), installFingerprint(dir));
  }
}

let sourceFileList: string[] | undefined;

// The files in the given directory that git does not ignore. Build outputs
// are ignored, so only the sources are listed.
function sourceFiles(dir: string): string[] {
  sourceFileList ??= execFileSync(
    'git',
    ['ls-files', '-co', '--exclude-standard', '-z'],
    { cwd: extensionRoot, encoding: 'utf-8', maxBuffer: maxOutputSize }
  )
    .split('\0')
    .filter((file) => file.length > 0);
  // Packaging writes <dir>/commit and removes it afterwards. An interrupted
  // run leaves it behind.
  return sourceFileList.filter(
    (file) => file.startsWith(`${dir}/`) && file !== `${dir}/commit`
  );
}

// All files in the given directory. This is for inputs that git does not
// list, like the outputs of earlier steps and the files of a submodule.
function allFiles(dir: string): string[] {
  const absolute = path.join(extensionRoot, dir);
  if (!fs.existsSync(absolute)) {
    return [];
  }
  return fs.readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const child = `${dir}/${entry.name}`;
    return entry.isDirectory() ? allFiles(child) : [child];
  });
}

function readInput(file: string): Buffer | undefined {
  try {
    return fs.readFileSync(path.join(extensionRoot, file));
  } catch {
    return undefined;
  }
}

// Identifies the content of the inputs of the given step.
function fingerprint(step: Step): string {
  const hash = crypto.createHash('sha256');
  for (const file of [...new Set(step.inputs())].sort()) {
    const content = readInput(file);
    const size = content ? String(content.length) : 'missing';
    hash.update(`${file}\0${size}\0`);
    if (content) {
      hash.update(content);
    }
  }
  return hash.digest('hex');
}

function stampFile(name: string): string {
  return path.join(stampDir, `${name.replace(':', '-')}.stamp`);
}

function readStamp(name: string): string | undefined {
  try {
    return fs.readFileSync(stampFile(name), 'utf-8');
  } catch {
    return undefined;
  }
}

function writeStamp(name: string, key: string) {
  fs.mkdirSync(stampDir, { recursive: true });
  fs.writeFileSync(stampFile(name), key);
}

function isPresent(output: string): boolean {
  const absolute = path.join(extensionRoot, output);
  if (!fs.existsSync(absolute)) {
    return false;
  }
  return (
    !fs.statSync(absolute).isDirectory() || fs.readdirSync(absolute).length > 0
  );
}

// Returns the steps that have to run. A step is up to date when its inputs
// match its stamp and its outputs exist.
function pendingSteps(steps: Step[]): PendingStep[] {
  const pending: PendingStep[] = [];
  const skipped: string[] = [];
  for (const step of steps) {
    const key = fingerprint(step);
    if (
      !force &&
      readStamp(step.script) === key &&
      step.outputs.every(isPresent)
    ) {
      skipped.push(step.script);
    } else {
      pending.push({ step, key });
    }
  }
  if (skipped.length > 0) {
    console.log(`Steps are up to date, skip: ${skipped.join(', ')}`);
  }
  return pending;
}

// Stamps the steps that ran. A step whose inputs changed while it ran gets no
// stamp, so it runs again next time. This happens when lint fixes a file and
// when a file is edited during the build.
function stampSteps(pending: PendingStep[]) {
  for (const { step, key } of pending) {
    if (fingerprint(step) === key) {
      writeStamp(step.script, key);
    } else {
      console.log(
        `Inputs of ${step.script} changed while it ran, it runs again next time`
      );
    }
  }
}

// Runs the given steps that are not up to date, in parallel.
function runSteps(steps: Step[]) {
  const pending = pendingSteps(steps);
  runScripts(pending.map(({ step }) => step.script));
  stampSteps(pending);
}

// Starts the given step without waiting for it. Its output is only shown
// when it fails.
async function startStep(step: Step): Promise<void> {
  const pending = pendingSteps([step]);
  if (pending.length === 0) {
    return;
  }
  console.log(`Run in the background: ${step.script}`);
  await new Promise<void>((resolve, reject) => {
    exec(
      `npm run ${step.script}`,
      { cwd: extensionRoot, maxBuffer: maxOutputSize },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`${step.script} failed\n${stdout}${stderr}`));
        } else {
          resolve();
        }
      }
    );
  });
  stampSteps(pending);
}

// The build tooling. A change here can change the result of every step.
function toolingFiles(): string[] {
  return [
    ...sourceFiles('common'),
    ...sourceFiles('scripts'),
    'eslint.config.mjs',
    'package.json',
    'package-lock.json',
    'tsconfig.json'
  ];
}

// What the extensions use from qt-lib.
function qtLibFiles(): string[] {
  return [
    ...allFiles('qt-lib/out'),
    'qt-lib/package.json',
    'qt-lib/package-lock.json'
  ];
}

const qtCliStep: Step = {
  script: 'build:qt-cli',
  inputs: () => [...toolingFiles(), ...sourceFiles('qt-cli')],
  outputs: ['qt-core/res/qtcli']
};

const rootLintStep: Step = {
  script: 'lint',
  inputs: toolingFiles,
  outputs: []
};

const qtLibLintStep: Step = {
  script: 'lint:qt-lib',
  inputs: () => [...toolingFiles(), ...sourceFiles('qt-lib')],
  outputs: []
};

const qtLibCompileStep: Step = {
  script: 'compile:qt-lib',
  inputs: () => [...toolingFiles(), ...sourceFiles('qt-lib')],
  outputs: ['qt-lib/out/index.js']
};

const natvisStep: Step = {
  script: 'prepareNatvisFiles',
  inputs: () => [...toolingFiles(), ...allFiles('debugging_helpers/natvis')],
  outputs: ['qt-cpp/res/natvis']
};

function lintStep(name: string): Step {
  return {
    script: `lint:${name}`,
    inputs: () => [...toolingFiles(), ...sourceFiles(name), ...qtLibFiles()],
    outputs: []
  };
}

function manifest(name: string): Manifest {
  const file = path.join(extensionRoot, name, 'package.json');
  return JSON.parse(fs.readFileSync(file, 'utf-8')) as Manifest;
}

// The path of the package that package:<name> creates.
function vsixPath(name: string): string {
  return `${name}/out/${name}-${manifest(name).version}.vsix`;
}

// The outputs of earlier steps that go into the package of the given
// extension. Git ignores them, so sourceFiles does not list them.
function generatedFiles(name: string): string[] {
  if (name === 'qt-core') {
    return allFiles('qt-core/res/qtcli');
  }
  if (name === 'qt-cpp') {
    return allFiles('qt-cpp/res/natvis');
  }
  return [];
}

function packageStep(name: string): Step {
  return {
    script: `package:${name}`,
    inputs: () => [
      ...toolingFiles(),
      ...sourceFiles(name),
      ...qtLibFiles(),
      ...generatedFiles(name)
    ],
    outputs: [vsixPath(name)]
  };
}

// Lists the installed extensions as <publisher>.<name>@<version>.
function installedExtensions(profileArg: string): Set<string> {
  try {
    const output = execSync(
      `code --list-extensions --show-versions${profileArg}`,
      {
        cwd: extensionRoot,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore']
      }
    );
    return new Set(output.split('\n').map((line) => line.trim().toLowerCase()));
  } catch {
    return new Set();
  }
}

// Installs the packages of the given extensions that are not installed yet.
// An extension is up to date when its package matches its stamp and VS Code
// lists the extension with the same version. A different build with the same
// version that was installed in another way is not detected, use --force
// then.
function installExtensions(names: string[], profile: string | undefined) {
  const profileArg = profile ? ` --profile="${profile}"` : '';
  const keys = new Map(
    names.map((name) => {
      const hash = crypto.createHash('sha256');
      hash.update(fs.readFileSync(path.join(extensionRoot, vsixPath(name))));
      hash.update(`\0${profile ?? ''}`);
      return [name, hash.digest('hex')];
    })
  );
  let installed: Set<string> | undefined;
  const pending = names.filter((name) => {
    if (force || readStamp(`install:${name}`) !== keys.get(name)) {
      return true;
    }
    installed ??= installedExtensions(profileArg);
    const { publisher, version } = manifest(name);
    return !installed.has(`${publisher}.${name}@${version}`.toLowerCase());
  });
  const skipped = names.filter((name) => !pending.includes(name));
  if (skipped.length > 0) {
    console.log(
      `Extensions are up to date, skip install: ${skipped.join(', ')}`
    );
  }
  // qt-core goes first in its own call. The others depend on it, and when
  // it is installed in the same call VS Code may fetch it from the
  // Marketplace instead, which replaces the local build.
  const groups = [
    pending.filter((name) => name === 'qt-core'),
    pending.filter((name) => name !== 'qt-core')
  ];
  for (const group of groups) {
    if (group.length === 0) {
      continue;
    }
    const installArgs = group
      .map((name) => {
        const vsix = path.join(extensionRoot, vsixPath(name));
        return `--install-extension "${vsix}"`;
      })
      .join(' ');
    execSync(`code ${installArgs} --force${profileArg}`, {
      cwd: extensionRoot,
      stdio: 'inherit'
    });
    for (const name of group) {
      writeStamp(`install:${name}`, keys.get(name) ?? '');
    }
  }
}

async function main() {
  program.option('--profile <string>', 'Profile to install package');
  program.option('--extension <string>', 'Extension to generate package');
  program.option(
    '--force',
    'Ignore the stamps of the build steps and of the extension installs'
  );
  program.parse(process.argv);
  const options = program.opts();
  const targetExtension = options.extension as string;
  const profile = options.profile as string | undefined;
  const all = targetExtension === 'all';
  const targets = all ? extensions : [targetExtension];

  force = options.force === true;
  // qt-cli does not depend on the other steps, so it builds in the
  // background until the packages need it.
  const qtCliBuild = all ? startStep(qtCliStep) : Promise.resolve();
  if (all) {
    installPackages(['qt-lib']);
    // Lint qt-lib before the compile, so that the compile uses the fixed
    // sources.
    runSteps([rootLintStep, qtLibLintStep]);
    runSteps([qtLibCompileStep]);
  }
  // The root packages are already installed, otherwise this script could not
  // run, and qt-lib is installed above. Only the extensions are left.
  installPackages(targets);
  runSteps(targets.map(lintStep));
  if (targets.includes('qt-cpp')) {
    runSteps([natvisStep]);
  }
  await qtCliBuild;
  runSteps(targets.map(packageStep));
  installExtensions(targets, profile);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
