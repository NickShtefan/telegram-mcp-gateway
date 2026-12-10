import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installLayout } from '../platform.js';
import { agentCommand } from '../posixBackend.js';

const sha = 'a'.repeat(40);
const posix = process.platform === 'win32' ? describe.skip : describe;

posix('the installed agent command', () => {
  let dir: string;
  let command: string;
  /** Stands in for the Node runtime: prints the environment it was given and its arguments. */
  let runtime: string;
  const layout = () => ({ ...installLayout('linux', sha), node: runtime, application: '/opt/app' });
  const run = (args: string[], env: Record<string, string> = {}) => {
    try {
      return { code: 0, out: execFileSync('/bin/sh', [command, ...args], { env: { PATH: '/usr/bin:/bin', ...env }, encoding: 'utf8' }).trim() };
    } catch (err) {
      return { code: (err as { status: number }).status, out: String((err as { stdout?: string }).stdout ?? '').trim() };
    }
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tgmcp-agent-'));
    runtime = join(dir, 'runtime');
    writeFileSync(runtime, '#!/bin/sh\necho "roots=[${TG_MCP_UPLOAD_ROOTS-unset}] token=[${TG_MCP_TOKEN-unset}] url=[${TG_MCP_URL-unset}] other=[${OTHER-unset}] args=[$*]"\n');
    chmodSync(runtime, 0o755);
    command = join(dir, 'tg-mcp');
    writeFileSync(command, agentCommand(layout(), 7777));
    chmodSync(command, 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('runs the upload helper with nothing of the caller environment but the token, the address and TG_MCP_UPLOAD_ROOTS, which the helper ignores', () => {
    const staged = run(['upload', '--client', 'claude', 'chart.png'], { TG_MCP_UPLOAD_ROOTS: '/data/reports:/data/charts', OTHER: 'leaks' });
    expect(staged).toEqual({ code: 0,
      out: 'roots=[/data/reports:/data/charts] token=[] url=[http://127.0.0.1:7777/mcp] other=[unset] args=[/opt/app/dist/cli/index.js upload --client claude chart.png]' });
    // The variable is passed empty, not invented. The helper takes its directories from the gateway (upload.test.ts).
    expect(run(['upload', 'chart.png']).out).toContain('roots=[] ');
    expect(run(['stdio'], { TG_MCP_TOKEN: 'secret-token' }).out).toContain('token=[secret-token] url=[http://127.0.0.1:7777/mcp]');
  });

  it('still admits only the client-side subcommands', () => {
    for (const args of [['help'], ['version'], ['stdio'], ['upload'], ['setup', 'preflight']]) expect(run(args).code, args.join(' ')).toBe(0);
    for (const args of [['serve'], ['login'], ['user'], ['setup'], ['setup', 'owner'], ['uploads'], []]) {
      expect(run(args), args.join(' ')).toEqual({ code: 1, out: '' });
    }
  });

  it('keeps the exact command of releases up to 0.3.0 for the update that replaces it', () => {
    // An update proves every installed file against a known text before it switches releases.
    expect(agentCommand(layout(), 7777, true)).toBe('#!/bin/sh\ncase "$1" in help|version|stdio) ;; setup) case "$2" in preflight) ;; *) exit 1 ;; esac ;; *) exit 1 ;; esac\n'
      + `exec /usr/bin/env -i PATH=/usr/bin:/bin TG_MCP_TOKEN="\${TG_MCP_TOKEN-}" TG_MCP_URL="\${TG_MCP_URL-http://127.0.0.1:7777/mcp}" '${runtime}' '/opt/app/dist/cli/index.js' "$@"\n`);
    expect(agentCommand(layout(), 7777)).not.toBe(agentCommand(layout(), 7777, true));
    writeFileSync(command, agentCommand(layout(), 7777, true));
    expect(run(['upload', 'chart.png'])).toEqual({ code: 1, out: '' });
    expect(run(['stdio']).code).toBe(0);
  });
});
