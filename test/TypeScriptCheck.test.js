const { expect } = require('chai');
const { execFileSync, execSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const project = path.join(__dirname, '..');
const command = require('../package.json').scripts['type-check'];

// Runs the package.json command itself, so an echo in its place fails here too.
function check(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'typescript-check-'));
  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    for (const [name, contents] of Object.entries(files)) {
      fs.writeFileSync(path.join(root, name), contents);
    }
    execFileSync('git', ['add', '.'], { cwd: root });
    const output = execSync(`${command} 2>&1`, {
      cwd: project,
      env: { ...process.env, TYPESCRIPT_CHECK_ROOT: root },
      encoding: 'utf8',
    });
    return { passed: true, output };
  } catch (error) {
    return { passed: false, output: String(error.stdout) };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const config = include =>
  JSON.stringify({ compilerOptions: { strict: true, types: [] }, include });

describe('TypeScript check', function () {
  this.timeout(60000);

  it('passes when nothing is tracked', function () {
    const result = check({ 'index.js': 'module.exports = 1;\n' });
    expect(result.output).to.include('no tracked TypeScript files');
    expect(result.passed).to.equal(true);
  });

  it('fails on TypeScript without a tsconfig.json', function () {
    const result = check({ 'a.ts': 'export const a: number = 1;\n' });
    expect(result.passed).to.equal(false);
    expect(result.output).to.include('no tsconfig.json');
  });

  it('fails on a file the tsconfig.json leaves out', function () {
    const result = check({
      'a.ts': 'export const a: number = 1;\n',
      'b.ts': 'export const b: number = 1;\n',
      'tsconfig.json': config(['a.ts']),
    });
    expect(result.passed).to.equal(false);
    expect(result.output).to.include('does not cover: b.ts');
  });

  it('fails on a type error and passes once it is fixed', function () {
    const run = value =>
      check({ 'a.ts': `export const a: number = ${value};\n`, 'tsconfig.json': config(['*.ts']) });
    const broken = run("'one'");
    expect(broken.passed).to.equal(false);
    expect(broken.output).to.include('TS2322');
    expect(run('1').passed).to.equal(true);
  });
});
