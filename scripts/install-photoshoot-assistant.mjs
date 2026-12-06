import { mkdir, copyFile, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = os.homedir();
const config = path.join(home, '.config/meraki-photo-studio');
const skill = path.join(home, '.hermes/profiles/meraki/skills/meraki-photo-studio');
const units = path.join(home, '.config/systemd/user');
for (const dir of [config,skill,units]) await mkdir(dir,{recursive:true,mode:0o700});
await copyFile(path.join(repo,'scripts/hermes-photo-studio/SKILL.md'),path.join(skill,'SKILL.md'));
const env = path.join(config,'assistant.env');
try { await access(env); } catch {
  await writeFile(env, 'MERAKI_APP_URL=https://meraki-by-sam-git-codex-automated-photoshoots-meraki-by-sam.vercel.app\nMERAKI_USE_VERCEL_CLI=1\nMERAKI_VERCEL_SCOPE=meraki-by-sam\n', {mode:0o600});
}
const quote = value => JSON.stringify(value.replaceAll('%','%%'));
await writeFile(path.join(units,'meraki-photo-studio.service'),`[Unit]
Description=Prepare assisted Meraki Photo Studio tasks (no image generation)
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=${repo.replaceAll('%','%%')}
EnvironmentFile=${env.replaceAll('%','%%')}
Environment=PATH=${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin
ExecStart=${quote(process.execPath)} ${quote(path.join(repo,'scripts/photoshoot-assist.mjs'))} watch --changes
TimeoutStartSec=5min
UMask=0077
`);
await writeFile(path.join(units,'meraki-photo-studio.timer'),`[Unit]
Description=Check Meraki Photo Studio for new assisted tasks

[Timer]
OnBootSec=2min
OnUnitActiveSec=2min
Unit=meraki-photo-studio.service

[Install]
WantedBy=timers.target
`);
console.log('Installed the Hermes skill and a disabled Photo Studio timer. Configure the private Meraki key, run watch once to verify access, then enable meraki-photo-studio.timer. No other Hermes jobs or services were changed.');
