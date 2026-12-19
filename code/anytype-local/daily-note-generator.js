#!/usr/bin/env node
// DEPRECATED — superseded by ~/.hermes/scripts/generate-and-sync-daily-report.py
// Do not use. Kept for reference only.

/**
 * Daily Note Generator - Creates daily summary in AnyType
 * 
 * Reads OpenClaw workspace files, generates summary, and syncs to AnyType
 * 
 * Usage:
 *   node daily-note-generator.js [--date YYYY-MM-DD] [--dry-run]
 * 
 * Environment:
 *   ANYTYPE_API_KEY, ANYTYPE_SPACE_ID, ANYTYPE_API_URL
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const WORKSPACE_DIR = process.env.OPENCLAW_WORKSPACE_DIR || process.env.HOME + '/.openclaw/workspace';
const MEMORY_DIR = WORKSPACE_DIR + '/memory';

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function run(command, timeout = 5000) {
  try {
    return execSync(command, {
      encoding: 'utf-8',
      timeout,
      maxBuffer: 1024 * 1024
    }).trim();
  } catch (e) {
    return '';
  }
}

function extractTime(line) {
  const match = line.match(/^.*?(\d{2}:\d{2}:\d{2})/);
  return match ? match[1] : null;
}

function uniq(items) {
  return [...new Set(items.filter(Boolean))];
}

function sortByTime(items) {
  return [...items].sort((a, b) => {
    const aTime = a.match(/(\d{2}:\d{2}:\d{2})/);
    const bTime = b.match(/(\d{2}:\d{2}:\d{2})/);
    if (!aTime && bTime) return 1;
    if (aTime && !bTime) return -1;
    return (aTime ? aTime[1] : '').localeCompare(bTime ? bTime[1] : '');
  });
}

function getYesterdayDate() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return d.toISOString().split('T')[0];
}

function formatDate(dateStr) {
  const d = new Date(dateStr);
  return d.toLocaleDateString('en-US', { 
    weekday: 'long', 
    year: 'numeric', 
    month: 'long', 
    day: 'numeric' 
  });
}

function getAgentMeshPassword() {
  try {
    const envFile = fs.readFileSync('/home/rob/.local/share/agentmesh/agentmesh.env', 'utf-8');
    const match = envFile.match(/AGENTMESH_PASSWORD="?([^"\n]+)"?/);
    return match ? match[1].trim() : null;
  } catch (e) { return null; }
}

function collectAgentMeshActivity(dateStr) {
  const password = getAgentMeshPassword();
  if (!password) return '';

  const sqlFile = `/tmp/agentmesh-daily-${dateStr}.sql`;
  fs.writeFileSync(sqlFile, `
\\pset format unaligned
\\pset tuples_only on
\\pset fieldsep '\\x1f'
SELECT to_char(created_at AT TIME ZONE 'Asia/Tokyo', 'HH24:MI:SS'),
       agent, role, content
FROM messages
WHERE DATE(created_at AT TIME ZONE 'Asia/Tokyo') = '${dateStr}'
  AND role IN ('user', 'assistant')
ORDER BY created_at;
`);

  const output = run(
    `PGPASSWORD=${shellQuote(password)} psql "host=127.0.0.1 port=5433 dbname=agentmesh user=agentmesh" -f ${shellQuote(sqlFile)}`,
    15000
  );
  try { fs.unlinkSync(sqlFile); } catch (e) {}

  const rows = output.split('\n').filter(Boolean);
  if (!rows.length) return '';

  const byAgent = {};
  for (const row of rows) {
    const parts = row.split('\x1f');
    if (parts.length < 4) continue;
    const [time, agent, role, ...rest] = parts;
    const content = rest.join('\x1f').replace(/\s+/g, ' ').trim();
    if (!content) continue;
    if (!byAgent[agent]) byAgent[agent] = [];
    const snippet = content.slice(0, 120);
    byAgent[agent].push(`  - ${time} [${role}]: ${snippet}${content.length > 120 ? '…' : ''}`);
  }

  if (!Object.keys(byAgent).length) return '';

  const sections = Object.entries(byAgent).map(([agent, bullets]) =>
    `### ${agent}\n${bullets.join('\n')}`
  );

  return `\n## Agent Mesh Activity\n\n${sections.join('\n\n')}\n`;
}

function readDailyMemory(dateStr) {
  const file = path.join(MEMORY_DIR, `${dateStr}.md`);
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file, 'utf-8');
}

function collectLocalSystemActivity(dateStr) {
  const dateRe = `^${dateStr}T`;
  const sections = [];

  const sessionLines = run(
    `rg ${shellQuote(`${dateRe}.*(lightdm: pam_unix\\(lightdm-autologin:session\\)|System is powering down|kernel: Linux version)`)} /var/log/auth.log /var/log/syslog`
  ).split('\n');
  const sessionBullets = sortByTime(uniq(sessionLines.map(line => {
    const time = extractTime(line);
    if (!time) return null;
    if (line.includes('session opened')) return `- ${time}: desktop session opened for rob`;
    if (line.includes('System is powering down')) return `- ${time}: system powered down`;
    if (line.includes('kernel: Linux version')) return `- ${time}: system booted`;
    return null;
  })));
  if (sessionBullets.length) {
    sections.push(`### Sessions\n${sessionBullets.join('\n')}`);
  }

  const sudoLines = run(
    `rg ${shellQuote(`${dateRe}.*(sudo:.*COMMAND=|polkitd.*successfully authenticated)`)} /var/log/auth.log`
  ).split('\n');
  const sudoBullets = sortByTime(uniq(sudoLines.map(line => {
    const time = extractTime(line);
    if (!time) return null;
    const command = line.match(/COMMAND=(.*)$/);
    if (command) return `- ${time}: sudo ran \`${command[1]}\``;
    if (line.includes('org.aptkit.install-or-remove-packages')) {
      return `- ${time}: authorized package install/update via Update Manager`;
    }
    return null;
  })));
  if (sudoBullets.length) {
    sections.push(`### Privileged Actions\n${sudoBullets.join('\n')}`);
  }

  const aptHistory = run(
    `awk ${shellQuote(`/^Start-Date: ${dateStr}/,/^End-Date/ { print }`)} /var/log/apt/history.log`
  );
  const dpkgLines = run(
    `rg ${shellQuote(`^${dateStr} .* (install|upgrade|remove|purge) `)} /var/log/dpkg.log`
  ).split('\n').filter(Boolean);
  const packageBullets = [];
  if (aptHistory) {
    const start = aptHistory.match(/Start-Date:\s+([0-9-]+)\s+([0-9:]+)/);
    const command = aptHistory.match(/Commandline:\s+(.+)/);
    const upgrade = aptHistory.match(/Upgrade:\s+(.+)/);
    if (start && command) packageBullets.push(`- ${start[2]}: apt transaction: \`${command[1]}\``);
    if (upgrade) packageBullets.push(`- Updated packages: ${upgrade[1]}`);
  } else if (dpkgLines.length) {
    packageBullets.push(`- ${dpkgLines.length} dpkg package changes recorded`);
  }
  if (packageBullets.length) {
    sections.push(`### Package Changes\n${packageBullets.join('\n')}`);
  }

  const hardwareLines = run(
    `rg ${shellQuote(`${dateRe}.*(usb .*: (new|USB disconnect)|Product:|Manufacturer:|SerialNumber:|udisksd.*Mounted)`)} /var/log/syslog`
  ).split('\n');
  const hardwareBullets = [];
  let pendingUsb = null;
  for (const line of hardwareLines) {
    const time = extractTime(line);
    if (!time) continue;
    const product = line.match(/Product: (.+)$/);
    const mounted = line.match(/Mounted (.+?) at (.+?) on behalf/);
    if (product) {
      pendingUsb = `${time}: USB device detected: ${product[1]}`;
    }
    if (mounted) {
      hardwareBullets.push(`- ${time}: mounted ${mounted[1]} at \`${mounted[2]}\``);
    }
  }
  if (pendingUsb) hardwareBullets.unshift(`- ${pendingUsb}`);
  if (hardwareBullets.length) {
    sections.push(`### Hardware / Media\n${uniq(hardwareBullets).join('\n')}`);
  }

  const issueLines = run(
    `rg ${shellQuote(`${dateRe}.*(oom-kill|Killed process|segfault|trap invalid opcode|Failed with result|HTTP 404|model_not_found|bind: address already in use)`)} /var/log/syslog /var/log/kern.log`
  ).split('\n').filter(Boolean);
  const issueBullets = [];
  const nodeExporterFailures = issueLines.filter(line => line.includes('node_exporter.service') || line.includes('bind: address already in use')).length;
  const modelFailures = issueLines.filter(line => line.includes('model_not_found') || line.includes('HTTP 404')).length;
  for (const line of issueLines) {
    const time = extractTime(line);
    if (!time) continue;
    if (line.includes('oom-kill')) {
      const task = line.match(/task=([^,\s]+)/);
      if (task) issueBullets.push(`- ${time}: OOM killer selected \`${task[1]}\``);
    } else if (line.includes('Killed process')) {
      const process = line.match(/\(([^)]+)\)/);
      issueBullets.push(`- ${time}: killed process ${process ? `\`${process[1]}\`` : ''}`.trim());
    } else if (line.includes('segfault')) {
      const process = line.match(/kernel: ([^[]+)/);
      issueBullets.push(`- ${time}: process crash/segfault: ${process ? `\`${process[1].trim()}\`` : 'unknown process'}`);
    } else if (line.includes('trap invalid opcode')) {
      const process = line.match(/traps: ([^[]+)/);
      issueBullets.push(`- ${time}: invalid-opcode trap: ${process ? `\`${process[1].trim()}\`` : 'unknown process'}`);
    }
  }
  if (nodeExporterFailures) {
    issueBullets.push(`- Repeated node_exporter failures: port 9100 already in use (${nodeExporterFailures} matching log lines)`);
  }
  if (modelFailures) {
    issueBullets.push(`- Repeated local OpenClaw model/provider failures: ${modelFailures} matching log lines`);
  }
  if (issueBullets.length) {
    sections.push(`### Errors / Crashes\n${sortByTime(uniq(issueBullets)).join('\n')}`);
  }

  if (!sections.length) return '';
  return `\n## Local System Activity\n\n${sections.join('\n\n')}\n`;
}

function generateDailyNote(dateStr) {
  const displayDate = formatDate(dateStr);
  const memoryContent = readDailyMemory(dateStr) || 'No daily notes recorded.';
  const agentMeshActivity = collectAgentMeshActivity(dateStr);
  const localSystemActivity = collectLocalSystemActivity(dateStr);
  
  // Get git activity
  let gitActivity = '';
  try {
    const gitLog = run('cd ~/.openclaw/workspace && git log --oneline -5 --since="24 hours ago" 2>/dev/null || echo ""');
    if (gitLog.trim()) {
      gitActivity = `\n## Git Activity\n\`\`\`\n${gitLog}\n\`\`\`\n`;
    }
  } catch (e) {}

  const content = `# Daily Summary - ${displayDate}

**Date:** ${dateStr}  
**Generated by:** OpenClaw 🤖

## Activity Log

${memoryContent}
${agentMeshActivity}
${localSystemActivity}
${gitActivity}
---
*Auto-generated at ${new Date().toISOString()}*
`;

  return { title: `Daily Summary - ${displayDate}`, content, dateStr };
}

async function main() {
  // Parse args
  let dateStr = process.argv.find((arg, i) => process.argv[i-1] === '--date') || getYesterdayDate();
  const dryRun = process.argv.includes('--dry-run');
  
  const note = generateDailyNote(dateStr);
  
  // Save to temp file
  const tempFile = `/tmp/daily-note-${dateStr}.md`;
  fs.writeFileSync(tempFile, note.content);
  
  console.log(`📝 Generated: ${note.title}`);

  if (dryRun) {
    console.log(`Dry run only. Generated markdown: ${tempFile}`);
    console.log(note.content);
    return;
  }
  
  // Sync to AnyType
  const syncScript = path.join(__dirname, 'sync-to-anytype.js');
  const cmd = `node "${syncScript}" "${tempFile}"`;
  
  try {
    const result = execSync(cmd, { encoding: 'utf-8' });
    console.log(result);
    fs.unlinkSync(tempFile); // Clean up
    console.log('✅ Daily note synced to AnyType');
  } catch (err) {
    console.error('❌ Sync failed:', err.message);
    console.log(`   Temp file: ${tempFile}`);
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
