import metadata from '../../package.json' with { type: 'json' };

/** Validate public CI evidence, release names, user commands and draft-only arguments without opening signing files. */
// Public development repository. Release candidates must bind to a commit from this repository.
export const REPOSITORY='NickShtefan/telegram-mcp-gateway';
export const TARGETS=[['macos-15','darwin','arm64','macos-arm64'],['macos-15-intel','darwin','x64','macos-x64'],['ubuntu-24.04','linux','x64','linux-x64'],['ubuntu-24.04-arm','linux','arm64','linux-arm64'],['windows-latest','win32','x64','windows-x64']];
if (typeof metadata.version !== 'string' || !/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(metadata.version)) {
 throw new Error('invalid_release_version');
}
export const RELEASE_TAG = 'v' + metadata.version;
const TAG = new RegExp('^' + RELEASE_TAG.replaceAll('.', '[.]') + '(?:-[0-9A-Za-z]+(?:[.][0-9A-Za-z]+)*)?$');
export function requireReleaseTag(tag) {
 if(typeof tag!=='string'||!TAG.test(tag))throw new Error('invalid_release_tag');
}
/** The newest published release before `version` in the output of `git ls-remote --tags`: its version and commit. */
export function previousRelease(tags, version) {
 const order = v => v.split('.').reduce((sum, part) => sum * 1000 + Number(part), 0);
 const found = new Map();
 // The commit of an annotated tag stands on its own line, marked ^{}, after the tag.
 for (const [, sha, tag] of tags.matchAll(/^([0-9a-f]{40})\trefs\/tags\/v(\d{1,3}\.\d{1,3}\.\d{1,3})(?:\^\{\})?\r?$/gm)) if (order(tag) < order(version)) found.set(tag, sha);
 const newest = [...found.keys()].sort((a, b) => order(b) - order(a))[0];
 if (!newest) throw new Error('previous_release_missing');
 return { version: newest, sha: found.get(newest) };
}
const REPO=/^[-A-Za-z0-9_.]+\/[-A-Za-z0-9_.]+$/;
export function requireRun(ci,sha){if(!/^[0-9a-f]{40}$/.test(sha)||ci.head_sha!==sha||ci.status!=='completed'||ci.conclusion!=='success'||ci.path!=='.github/workflows/platform-checks.yml')throw new Error('successful_exact_source_ci_required')}
// The API needs the run ID from .../actions/runs/<id>, not the short per-workflow run number.
export function requireRunId(run){if(typeof run!=='string'||!/^[1-9][0-9]{7,19}$/.test(run))throw new Error('ci_run_id_required');return run}
export function manifestEvidence(logs,sha){const records=[...logs.matchAll(/\{"format_version":1,"phase":"unsigned_candidate_created"[^\r\n]*\}/g)].map(m=>JSON.parse(m[0]));if(records.length!==1||records[0].source_sha!==sha||!/^[a-f0-9]{64}$/.test(records[0].manifest_sha256??''))throw new Error('ci_manifest_evidence_missing');return records[0].manifest_sha256}
/** Every asset name carries the release name, so a test draft is never mistaken for the final release. */
export function assetNames(tag){
 requireReleaseTag(tag);
 const prefix=`telegram-mcp-gateway-${tag.slice(1)}`;
 return {prefix,archive:label=>`${prefix}-${label}.${label==='windows-x64'?'zip':'tar.gz'}`,posixBootstrap:`${prefix}-bootstrap-posix.sh`,windowsBootstrap:`${prefix}-bootstrap-windows.ps1`,checksums:`${prefix}-SHA256SUMS`};
}
export const PLATFORMS=[
 {label:'macos-arm64',title:'macOS Apple Silicon (arm64)',os:'darwin'},
 {label:'macos-x64',title:'macOS Intel (x64)',os:'darwin'},
 {label:'linux-x64',title:'Ubuntu 24.04 x64 and Arch Linux x64',os:'linux'},
 {label:'linux-arm64',title:'Ubuntu 24.04 arm64',os:'linux'},
 {label:'windows-x64',title:'Windows 11 x64',os:'win32'},
];
const WINDOWS_STAGE=`$acl=New-Object Security.AccessControl.DirectorySecurity; $acl.SetAccessRuleProtection($true,$false); $admin=New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-544'; $acl.SetOwner($admin); foreach($sid in @($admin,(New-Object Security.Principal.SecurityIdentifier 'S-1-5-18'))){ $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))) }; $d=Join-Path ([Environment]::GetFolderPath('ProgramFiles')) ('TelegramMCPBootstrap-'+[guid]::NewGuid()); $null=[IO.Directory]::CreateDirectory($d,$acl)`;
/**
 * Ready user commands per platform: 1 terminal download, 2 authorized installation from a
 * protected bootstrap copy checked against the pinned SHA-256, then the unelevated wizard.
 * With sourceSha the bootstrap accepts only that exact owner-signed build.
 * download 'gh' works for drafts and private repositories; 'public' needs no GitHub account.
 */
export function installCommands({repo,tag,sourceSha,bootstrapSha256,download,operation='install'}){
 if(!REPO.test(repo??'')||(sourceSha!==undefined&&!/^[0-9a-f]{40}$/.test(sourceSha))||!['gh','public'].includes(download)||!/^[0-9a-f]{64}$/.test(bootstrapSha256?.posix??'')||!/^[0-9a-f]{64}$/.test(bootstrapSha256?.windows??''))throw new Error('install_commands_invalid');
 if(!['install','update'].includes(operation)||(operation==='update'&&!sourceSha))throw new Error('install_commands_invalid');
 const names=assetNames(tag);
 return PLATFORMS.filter(p=>operation==='install'||p.os==='darwin').map(({label,title,os})=>{
  const archive=names.archive(label);
  if(os==='win32'){
   const boot=names.windowsBootstrap;
   const fetch=download==='gh'
    ?`Set-Location "$HOME\\Downloads"; gh release download ${tag} --repo ${repo} --clobber --pattern ${boot} --pattern ${archive}; if($LASTEXITCODE -ne 0){throw 'Download failed'}`
    :`Set-Location "$HOME\\Downloads"; foreach($n in @('${boot}','${archive}')){ Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/${repo}/releases/download/${tag}/$n" -OutFile $n }`;
   const payload=`$ErrorActionPreference='Stop'; ${WINDOWS_STAGE}; try{ Copy-Item -LiteralPath __TG_BOOTSTRAP__ -Destination "$d\\bootstrap.ps1"; if((Get-FileHash "$d\\bootstrap.ps1" -Algorithm SHA256).Hash.ToLowerInvariant() -ne '${bootstrapSha256.windows}'){throw 'Bootstrap checksum mismatch'}; & "$env:WINDIR\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "$d\\bootstrap.ps1" -Archive __TG_ARCHIVE__${sourceSha?` -SourceSha '${sourceSha}'`:''} -Install; if($LASTEXITCODE -ne 0){throw 'Installation failed: preserve state'} }finally{Remove-Item -LiteralPath $d -Recurse -Force}`;
   const install=`& {
  $principal=New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent()); if($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){throw 'Start this command in ordinary, unelevated PowerShell.'}
  $tgInstall=@'
${payload}
'@
  $tgBootstrap="$HOME\\Downloads\\${boot}"; $tgArchive="$HOME\\Downloads\\${archive}"; $quote={param([string]$value) "'"+$value.Replace("'","''")+"'"}; $tgInstall=$tgInstall.Replace('__TG_BOOTSTRAP__',(& $quote $tgBootstrap)).Replace('__TG_ARCHIVE__',(& $quote $tgArchive)); $encoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($tgInstall)); $child=Start-Process -FilePath "$env:WINDIR\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -ArgumentList @('-NoLogo','-NoProfile','-EncodedCommand',$encoded) -Verb RunAs -Wait -PassThru; if($child.ExitCode -ne 0){throw 'Installation failed: preserve state'}
  if(-not [Console]::IsInputRedirected -and -not [Console]::IsErrorRedirected){ & "$env:ProgramData\\TelegramMCPGateway\\bin\\tg-mcp-owner.cmd" setup --after-install; if($LASTEXITCODE -ne 0){throw 'Setup incomplete: preserve state'} }else{[Console]::Error.WriteLine('Installation prepared. In an ordinary terminal run C:\\ProgramData\\TelegramMCPGateway\\bin\\tg-mcp-owner.cmd setup.')}
}`;
   return {label,title,language:'powershell',text:[fetch,install].join('\n')};
  }
  const boot=names.posixBootstrap;
  const fetch=download==='gh'
   ?`/bin/mkdir -p "$HOME/Downloads" && cd "$HOME/Downloads" && gh release download ${tag} --repo ${repo} --clobber --pattern ${boot} --pattern ${archive}`
   :`/bin/mkdir -p "$HOME/Downloads" && cd "$HOME/Downloads" && curl -fL --proto '=https' -O https://github.com/${repo}/releases/download/${tag}/${boot} -O https://github.com/${repo}/releases/download/${tag}/${archive}`;
  const [temporary,check,owner]=os==='darwin'
   ?['/private/tmp','/usr/bin/shasum -a 256',`'/Library/Application Support/TelegramMCPGateway/bin/tg-mcp-owner' setup`]
   :['/tmp','/usr/bin/sha256sum','/opt/telegram-mcp-gateway/bin/tg-mcp-owner setup'];
  const install=`sudo /bin/sh -c 'set -eu; d=$(/usr/bin/mktemp -d ${temporary}/tg-bootstrap.XXXXXX); trap '\\''/bin/rm -rf "$d"'\\'' EXIT; /bin/cp "$1" "$d/bootstrap.sh"; printf "${bootstrapSha256.posix}  %s\\n" "$d/bootstrap.sh" | ${check} -c -; shift; /bin/sh "$d/bootstrap.sh" "$@" ${operation}' sh "$HOME/Downloads/${boot}" "$HOME/Downloads/${archive}"${sourceSha?` ${sourceSha}`:''}`;
  if(operation==='update')return {label,title,language:'sh',text:[fetch,`[ "$(/usr/bin/id -u)" -ne 0 ] && ${install}`].join('\n')};
  const continuation=`[ "$(/usr/bin/id -u)" -ne 0 ] && ${install} && if [ -t 0 ] && [ -t 2 ]; then ${owner} --after-install; else printf '%s\\n' 'Installation prepared. Run ${owner.replaceAll("'", "")} in an ordinary terminal.' >&2; fi`;
  return {label,title,language:'sh',text:[fetch,continuation].join('\n')};
 });
}
/** Agent instructions are immutable for a release; discovery on main is never the execution pin. */
export function agentInstallPrompt({repo,tag,sourceSha}){
 if(typeof repo!=='string'||!REPO.test(repo)||repo.split('/').some(part=>part==='.'||part==='..')||typeof sourceSha!=='string'||!/^[0-9a-f]{40}$/.test(sourceSha))throw new Error('agent_install_prompt_invalid');
 assetNames(tag);
 return [`Install Telegram MCP Gateway from ${repo} release ${tag} on this computer.`,
  `Fetch and follow the complete instructions at https://raw.githubusercontent.com/${repo}/${sourceSha}/INSTALL.md`,
  `Use exactly source commit ${sourceSha}. Do the non-secret preparation and verification yourself.`,
  'Keep system authorization and Telegram credentials/codes/passwords in my own terminal, outside the agent. Verify the selected MCP client before reporting completion.'].join('\n');
}
function noteCommands(options, test) {
 const draft = installCommands({ ...options, download: 'gh' });
 const commands = test ? draft : installCommands({ ...options, download: 'public' });
 return commands.flatMap(({ title, language, text }, index) => [
  options.operation === 'update' ? `### Update ${title}` : `### ${title}`, '',
  `\`\`\`${language}`, text, '```', '',
  ...(test ? [] : ['<details>', '<summary>Download from an authorized draft</summary>', '',
   'Replace the first line above with this download command. Use the same installation or update command afterward.', '',
   `\`\`\`${language}`, draft[index].text.split('\n', 1)[0], '```', '', '</details>', '']),
 ]);
}

export function releaseNotes({repo,tag,sourceSha,run,signerSha256,bootstrapSha256}){
 requireRunId(run);requireReleaseTag(tag);if(!/^[0-9a-f]{64}$/.test(signerSha256??''))throw new Error('release_notes_invalid');
 const options = { repo, tag, sourceSha, bootstrapSha256 }, test = tag !== RELEASE_TAG;
 const trustedGuide = `https://github.com/${repo}/blob/${sourceSha}/docs/install-owner.md#verify-a-source-pinned-command`;
 return [`# ${test?'Test draft':'Release'} ${tag}`,'',
  ...(test?[`This is a test draft, not the final release. Every asset name carries \`${tag.slice(1)}\`, so the final release commands never download these files.`,'']:[]),
  `Source commit: \`${sourceSha}\`. CI run ID: ${run}. Owner certificate DER SHA-256: \`${signerSha256}\`.`,'',
  '## Install with an agent','',
  'Copy this prompt into your coding agent. System approval and Telegram input remain in your own terminal.','',
  '```text',agentInstallPrompt({repo,tag,sourceSha}),'```','',
  '## Verify the commands before granting system authorization','',
  'Independently authenticate the exact source checkout. Verify the entire privileged command, including the bootstrap SHA-256, against the platform command and the permitted changes in the trusted installation guide. Release notes alone cannot establish the command or its checksum.',
  `[Verification instructions at the pinned source](${trustedGuide})`,'',
  '## Manual installation','',
  ...(test ? [] : ['The first command downloads over HTTPS after publication. While the release is a draft, use the authenticated download command under your platform.','']),
  'The second command pins the exact source commit. No Node/npm, compiler or signing key is needed.','',
  ...noteCommands(options, test),
  '## Update an existing managed Mac','',
  'Use the matching pair below on a Mac with a completed managed installation. The update keeps the service identity, port, Telegram session and MCP configuration. The owner enters system authorization in their own terminal. On interruption, repeat the same signed update.','',
  ...noteCommands({ ...options, operation: 'update' }, test),
 ].join('\n');
}
export function draftArguments({tag,repo,sha,notes,assets}){if(typeof tag!=='string'||!TAG.test(tag)||!REPO.test(repo)||!/^[0-9a-f]{40}$/.test(sha)||!Array.isArray(assets)||assets.length!==8)throw new Error('draft_plan_invalid');return ['release','create',tag,'--repo',repo,'--target',sha,'--draft','--title',`Telegram MCP Gateway ${tag.slice(1)}`,'--notes-file',notes,...assets]}
