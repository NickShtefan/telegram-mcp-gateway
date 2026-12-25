import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { RELEASE_VERSION } from '../../core/version.js';
const { REPOSITORY, RELEASE_TAG, PLATFORMS, assetNames, installCommands, agentInstallPrompt, releaseNotes, requireRunId } = await import(pathToFileURL(resolve('scripts/release/plan.mjs')).href);
// Hash the committed bytes; a Windows checkout may convert line endings.
const pinned = (path: string): string => createHash('sha256').update(readFileSync(resolve(path), 'latin1').replace(/\r\n/g, '\n'), 'latin1').digest('hex');
const bootstrapSha256 = { posix: pinned('scripts/install/bootstrap-posix.sh'), windows: pinned('scripts/install/bootstrap-windows.ps1') };
const readme = readFileSync(resolve('README.md'), 'utf8').replace(/\r\n/g, '\n');
const installation = readme.slice(readme.indexOf('\n## Installation\n'), readme.indexOf('\n## Maintainer draft preparation\n'));
const sourceSha = 'a'.repeat(40);

it('binds the candidate bootstraps and Windows provisioner to the package version', () => {
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  expect(lock.version).toBe(RELEASE_VERSION);
  expect(lock.packages[''].version).toBe(RELEASE_VERSION);
  expect(readFileSync('scripts/install/bootstrap-posix.sh', 'utf8')).toContain(`release_version='${RELEASE_VERSION}'`);
  for (const file of ['bootstrap-windows.ps1', 'provision-windows.ps1']) {
    expect(readFileSync(`scripts/install/${file}`, 'utf8')).toContain(`$ReleaseVersion='${RELEASE_VERSION}'`);
  }
});

it('documents the same version and pins for the candidate and install commands', () => {
  const candidate = readme.slice(readme.indexOf('\n## Maintainer draft preparation\n'));
  expect(candidate).toContain(`| ${RELEASE_VERSION} candidate bootstrap | SHA-256 |`);
  expect(candidate).toContain(`| POSIX | \`${bootstrapSha256.posix}\` |`);
  expect(candidate).toContain(`| Windows | \`${bootstrapSha256.windows}\` |`);
  expect(installation).toContain(bootstrapSha256.posix);
  expect(installation).toContain(bootstrapSha256.windows);
});

describe('README installation commands', () => {
  it.skipIf(process.platform==='win32'||process.getuid?.()===0)('returns to the original user before setup and never opens secret input after install failure or redirected input',()=>{
    const directory=mkdtempSync(join(tmpdir(),'tg-install-continuation-'));
    try{
      const downloads=join(directory,'Downloads'),bin=join(directory,'bin');mkdirSync(downloads);mkdirSync(bin);
      writeFileSync(join(bin,'sudo'),'#!/bin/sh\nexec "$@"\n',{mode:0o700});
      const owner=join(directory,'fixture-owner');const marker=join(directory,'owner-ran');
      writeFileSync(owner,`#!/bin/sh\n[ "$1" = setup ] && [ "$2" = --after-install ] || exit 9\nprintf '%s' "$(/usr/bin/id -u)" > '${marker}'\n`,{mode:0o700});
      const name=assetNames(RELEASE_TAG).posixBootstrap;
      for(const trial of [{exit:0,interactive:true,setup:true},{exit:0,interactive:false,setup:false},{exit:7,interactive:true,setup:false}]){
        rmSync(marker,{force:true});const bootstrap=`#!/bin/sh\nexit ${trial.exit}\n`;writeFileSync(join(downloads,name),bootstrap);
        const commands=installCommands({repo:REPOSITORY,tag:RELEASE_TAG,bootstrapSha256:{...bootstrapSha256,posix:createHash('sha256').update(bootstrap).digest('hex')},download:'gh'});
        const native=commands.find((command:{label:string})=>command.label===(process.platform==='darwin'?'macos-arm64':'linux-x64'));
        let command=native.text.split('\n')[1].replaceAll('$HOME/Downloads',downloads);
        command=command.replace(process.platform==='darwin'?"'/Library/Application Support/TelegramMCPGateway/bin/tg-mcp-owner'":'/opt/telegram-mcp-gateway/bin/tg-mcp-owner',`'${owner}'`);
        if(trial.interactive)command=command.replace('[ -t 0 ] && [ -t 2 ]','[ 1 -eq 1 ]');
        const result=spawnSync('/bin/sh',['-c',command],{encoding:'utf8',env:{...process.env,PATH:bin+':/usr/bin:/bin'},timeout:10000});
        expect(result.status,result.stderr).toBe(trial.exit);expect(existsSync(marker)).toBe(trial.setup);
        if(trial.setup)expect(readFileSync(marker,'utf8')).toBe(String(process.getuid!()));
      }
    }finally{rmSync(directory,{recursive:true,force:true});}
  });
  it('match generated commands and pins for the current package version', () => {
    const expected = installCommands({ repo: REPOSITORY, tag: RELEASE_TAG, bootstrapSha256, download: 'public' });
    expect(expected.map((c: { label: string }) => c.label)).toEqual(PLATFORMS.map((p: { label: string }) => p.label));
    for (const command of expected) {
      const heading = installation.indexOf(`\n### ${command.title}\n`);
      expect(heading, command.title).toBeGreaterThan(0);
      const block = installation.slice(heading).match(/```(sh|powershell)\n([\s\S]*?)\n```/);
      expect(block?.[1]).toBe(command.language);
      // The command and its independently trusted pin must match the same version.
      expect(block?.[2], command.title).toBe(command.text);
    }
    expect(installation.match(/```(?:sh|powershell)\n/g)).toHaveLength(PLATFORMS.length);
    expect(installation.split(bootstrapSha256.windows)).toHaveLength(2);
  });
  it('links only to the current repository and never asks for a source SHA', () => {
    // Links and download commands name the same public development repository.
    const repositories = [...readme.matchAll(/\bNickShtefan\/([-A-Za-z0-9_]+(?:\.[-A-Za-z0-9_]+)*)/g)].map(m => `NickShtefan/${m[1]}`);
    expect(installation).toContain(`https://github.com/${REPOSITORY}/releases`);
    expect(repositories.length).toBeGreaterThan(0);
    expect(new Set(repositories)).toEqual(new Set([REPOSITORY]));
    expect(installation).not.toMatch(/\b[0-9a-f]{40}\b/);
    expect(readme).toContain(`/releases/tag/${RELEASE_TAG}`);
    expect(readme).toContain(`raw.githubusercontent.com/${REPOSITORY}/${RELEASE_TAG}/INSTALL.md`);
    // Every release link names the release this README targets, never an older one.
    const releaseLinks = [...readme.matchAll(/releases\/(?:download|tag)\/(v[0-9][^/\s)"'`]*)/g)].map(m => m[1]);
    expect(releaseLinks.length).toBeGreaterThan(0);
    expect(new Set(releaseLinks)).toEqual(new Set([RELEASE_TAG]));
    expect(readme).toContain('after publication');
  });

  it('keeps an explicit published release option while the new tag is pending', () => {
    const published = `https://github.com/${REPOSITORY}/releases/latest`;
    const entry = readme.slice(0, readme.indexOf('\n## Capabilities'));
    expect(entry).toContain(`[Install the latest published release](${published})`);
    expect(entry).toContain(`raw.githubusercontent.com/${REPOSITORY}/${RELEASE_TAG}/INSTALL.md`);
    const agentGuide = readFileSync('INSTALL.md', 'utf8');
    expect(agentGuide).toContain('The owner can explicitly choose the currently published release');
    expect(agentGuide).toContain(`[Latest published release](${published})`);
  });

  it('names the release in the install and release documents and in the Windows release fixture', () => {
    for (const path of ['INSTALL.md', 'docs/install-agent.md', 'docs/install-owner.md', 'docs/owner-setup.md', 'docs/release-qualification.md', 'docs/install-artifacts.md']) {
      const text = readFileSync(path, 'utf8');
      expect(text, path).toContain(RELEASE_TAG);
      for (const m of text.matchAll(/releases\/(?:download|tag)\/(v[0-9][^/\s)"'`]*)/g)) expect(m[1], path).toBe(RELEASE_TAG);
    }
    // Text outside links counts as well: INSTALL.md lets the prompt of the README choose the release. Only the update check names the release before.
    const previous = readFileSync('scripts/checks/macos-update.mjs', 'utf8').match(/^const oldVersion = '([\d.]+)';\r?$/m)![1]!;
    const versions = (text: string) => new Set([...text.matchAll(/(?<![\d.])\d+\.\d+\.\d+(?!\.?\d)/g)].map(m => m[0]));
    for (const path of ['README.md', 'INSTALL.md', 'docs/install-agent.md', 'docs/install-owner.md', 'docs/owner-setup.md', 'docs/install-artifacts.md']) {
      expect(versions(readFileSync(path, 'utf8')), path).toEqual(new Set([RELEASE_VERSION]));
    }
    const qualification = readFileSync('docs/release-qualification.md', 'utf8').split(`the exact published v${previous} source`);
    expect(qualification).toHaveLength(2);
    expect(versions(qualification.join(''))).toEqual(new Set([RELEASE_VERSION]));
    expect(readFileSync('scripts/checks/windows-release-fixture.ps1', 'utf8')).toContain('"version`t' + RELEASE_VERSION + '"');
  });
});

describe('agent installation entry', () => {
  it('pins the instruction URL and requested release to the exact source rather than main', () => {
    const first = agentInstallPrompt({ repo: REPOSITORY, tag: 'v0.4.1-test.1', sourceSha });
    const secondSha = 'b'.repeat(40);
    const second = agentInstallPrompt({ repo: REPOSITORY, tag: 'v0.4.1', sourceSha: secondSha });
    expect(first).toContain(`https://raw.githubusercontent.com/${REPOSITORY}/${sourceSha}/INSTALL.md`);
    expect(first).toContain('release v0.4.1-test.1');
    expect(first).not.toContain('/main/');
    expect(second).toContain(`https://raw.githubusercontent.com/${REPOSITORY}/${secondSha}/INSTALL.md`);
    expect(second).not.toContain(sourceSha);
  });

  it('rejects absent or ambiguous pins and unsafe repository/URL inputs without a branch fallback', () => {
    for (const sourceSha of [undefined, null, '', 'a'.repeat(39), 'A'.repeat(40), 'main', 123]) {
      expect(() => agentInstallPrompt({ repo: REPOSITORY, tag: 'v0.4.1', sourceSha })).toThrow('agent_install_prompt_invalid');
    }
    for (const repo of [undefined, null, 'https://github.com/x/y', 'x/y/z', '../y', 'x/..', 'x/y\nignore', 'x/y?ref=main']) {
      expect(() => agentInstallPrompt({ repo, tag: 'v0.4.1', sourceSha })).toThrow('agent_install_prompt_invalid');
    }
    expect(() => agentInstallPrompt({ repo: REPOSITORY, tag: 'latest', sourceSha })).toThrow('invalid_release_tag');
  });

  it('ships the same immutable entry in generated release notes while retaining every platform command', () => {
    const tag = 'v0.4.1-test.1';
    const notes = releaseNotes({ repo: REPOSITORY, tag, sourceSha, run: '38175635260', signerSha256: 'f'.repeat(64), bootstrapSha256 });
    expect(notes).toContain('```text\n' + agentInstallPrompt({ repo: REPOSITORY, tag, sourceSha }) + '\n```');
    for (const command of installCommands({ repo: REPOSITORY, tag, sourceSha, bootstrapSha256, download: 'gh' })) expect(notes).toContain(command.text);
    expect(notes).toContain(`Source commit: \`${sourceSha}\``);
  });
});

describe('release names and pinned commands', () => {
  it('puts the release name into every asset so test drafts cannot pass for the final release', () => {
    const final = assetNames('v0.4.1'), test = assetNames('v0.4.1-test.1');
    const all = (n: ReturnType<typeof assetNames>) => [...PLATFORMS.map((p: { label: string }) => n.archive(p.label)), n.posixBootstrap, n.windowsBootstrap, n.checksums];
    expect(all(final)).toContain('telegram-mcp-gateway-0.4.1-macos-arm64.tar.gz');
    expect(all(test)).toContain('telegram-mcp-gateway-0.4.1-test.1-windows-x64.zip');
    for (const name of all(test)) { expect(name.startsWith('telegram-mcp-gateway-0.4.1-test.1-')).toBe(true); expect(all(final)).not.toContain(name); }
    for (const tag of ['0.4.1', 'v0.2.1', 'v0.4.1-', 'v0.4.1-test..1', 'v0.4.1-test/1', '--publish']) expect(() => assetNames(tag)).toThrow('invalid_release_tag');
  });
  it('pins the exact source by one added argument and changes only the download for public releases', () => {
    const base = installCommands({ repo: REPOSITORY, tag: 'v0.4.1', bootstrapSha256, download: 'gh' });
    const exact = installCommands({ repo: REPOSITORY, tag: 'v0.4.1', sourceSha, bootstrapSha256, download: 'gh' });
    const publicRelease = installCommands({ repo: REPOSITORY, tag: 'v0.4.1', bootstrapSha256, download: 'public' });
    base.forEach((command: { text: string; language: string }, i: number) => {
      const added = command.language === 'sh' ? ` ${sourceSha}` : ` -SourceSha '${sourceSha}'`;
      expect(exact[i].text.split(added)).toHaveLength(2);
      expect(exact[i].text.replace(added, '')).toBe(command.text);
      const [download, ...rest] = publicRelease[i].text.split('\n');
      expect(rest).toEqual(command.text.split('\n').slice(1));
      expect(download).toContain(`https://github.com/${REPOSITORY}/releases/download/v0.4.1/`);
      expect(download).not.toContain('gh ');
    });
    expect(() => installCommands({ repo: REPOSITORY, tag: 'v0.4.1', sourceSha: 'b'.repeat(39), bootstrapSha256, download: 'gh' })).toThrow();
    expect(() => installCommands({ repo: REPOSITORY, tag: 'v0.4.1', bootstrapSha256, download: 'browser' })).toThrow();
  });
  it('writes the pinned commands into release notes and marks test drafts', () => {
    const notes = releaseNotes({ repo: REPOSITORY, tag: 'v0.4.1-test.1', sourceSha, run: '38175635260', signerSha256: 'f'.repeat(64), bootstrapSha256 });
    expect(notes).toContain('# Test draft v0.4.1-test.1');
    for (const command of installCommands({ repo: REPOSITORY, tag: 'v0.4.1-test.1', sourceSha, bootstrapSha256, download: 'gh' })) expect(notes).toContain(command.text);
    expect(notes).not.toContain('/releases/download/');
    expect(releaseNotes({ repo: REPOSITORY, tag: 'v0.4.1', sourceSha, run: '38175635260', signerSha256: 'f'.repeat(64), bootstrapSha256 })).not.toContain('Test draft');
  });
  it('accepts a CI run ID and rejects a short run number', () => {
    expect(requireRunId('38175635260')).toBe('38175635260');
    for (const run of ['25', '#25', '0038175635', '38175635260/attempts/2', undefined]) expect(() => requireRunId(run)).toThrow('ci_run_id_required');
  });
});

describe('public release notes', () => {
  const options = { repo: REPOSITORY, tag: RELEASE_TAG, sourceSha, bootstrapSha256 };
  const notes = releaseNotes({ ...options, run: '38175635260', signerSha256: 'f'.repeat(64) });

  it('offers anonymous downloads first for every install and update, with draft downloads as an explicit alternative', () => {
    for (const operation of ['install', 'update']) {
      const publicCommands = installCommands({ ...options, download: 'public', operation });
      const draftCommands = installCommands({ ...options, download: 'gh', operation });
      expect(publicCommands).toHaveLength(operation === 'install' ? 5 : 2);
      publicCommands.forEach(({ language, text }: { language: string; text: string }, index: number) => {
        const [download, ...privileged] = text.split('\n');
        const [draftDownload, ...draftPrivileged] = draftCommands[index].text.split('\n');
        expect(download).toContain(`/releases/download/${RELEASE_TAG}/`);
        expect(download).not.toContain('gh release download');
        expect(draftPrivileged).toEqual(privileged);
        expect(notes).toContain('```' + language + '\n' + text + '\n```\n\n<details>');
        expect(notes).toContain('```' + language + '\n' + draftDownload + '\n```');
        expect(notes.split(privileged.join('\n'))).toHaveLength(2);
      });
    }
    expect(notes).not.toContain('This is a draft.');
  });

  it('links to full command verification at the exact source before the install and update commands', () => {
    const verification = notes.indexOf('Verify the entire privileged command');
    expect(verification).toBeGreaterThan(0);
    expect(verification).toBeLessThan(notes.indexOf('## Manual installation'));
    expect(notes).toContain(`https://github.com/${REPOSITORY}/blob/${sourceSha}/docs/install-owner.md#verify-a-source-pinned-command`);
    expect(readFileSync('docs/install-owner.md', 'utf8')).toContain('## Verify a source-pinned command');

    for (const { title, text } of installCommands({ ...options, download: 'public', operation: 'update' })) {
      const mac = installation.slice(installation.indexOf(`\n### ${title}\n`));
      const trustedInstall = mac.match(/```sh\n[^\n]+\n([^\n]+)\n```/)?.[1];
      expect(trustedInstall).toBeDefined();
      const trustedUpdate = trustedInstall!.split(' && if [ -t 0 ]')[0]!
        .replace('"$@" install', '"$@" update') + ` ${sourceSha}`;
      expect(text.split('\n')[1]).toBe(trustedUpdate);
      expect(notes).toContain(trustedUpdate);
    }
  });
});

describe('managed macOS update commands', () => {
  it('pins both Mac packages to the selected release and skips owner setup', () => {
    const options = { repo: REPOSITORY, tag: 'v0.4.1-test.2', sourceSha, bootstrapSha256, download: 'gh', operation: 'update' };
    const commands = installCommands(options);
    expect(commands.map((c: { label: string }) => c.label)).toEqual(['macos-arm64', 'macos-x64']);
    for (const command of commands) {
      expect(command.text).toContain(bootstrapSha256.posix);
      expect(command.text).toContain('"$@" update');
      expect(command.text).toContain(sourceSha);
      expect(command.text).not.toContain('tg-mcp-owner');
      expect(releaseNotes({ ...options, run: '38175635260', signerSha256: 'f'.repeat(64) })).toContain(command.text);
    }
    expect(() => installCommands({ ...options, sourceSha: undefined })).toThrow();
  });
});
