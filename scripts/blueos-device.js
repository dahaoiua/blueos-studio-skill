#!/usr/bin/env node
// BlueOS 真机调试（BDB，随 Studio 分发）命令行封装（零依赖）
//
// BDB（BlueOS Debug Bridge，bdb.exe）位于 Studio 安装目录：
//   <Studio>/resources/app/extensions/blueos-debugger/node_modules/@blueos/bdb/win32-x64/bdb.exe
// 经蓝牙（或 USB）直接连接手表，可列出设备、安装 rpk、读取真机日志。
// bdb 自带常驻服务（127.0.0.1:9900）；bdb 服务未连接设备时会报 device offline，
// 本脚本在需要时会先执行 bdb connect <MAC> 完成连接。
//
// 用法：
//   node blueos-device.js devices [--json]
//   node blueos-device.js scan [--seconds 6]
//   node blueos-device.js connect [MAC]
//   node blueos-device.js install <rpk 文件 | 产物目录 | 工程目录> [--serial MAC] [--timeout 120]
//   node blueos-device.js log [--serial MAC] [--seconds N] [--save 文件] [--filter 正则] [--append]
//
// 通用选项：
//   --serial <MAC>     蓝牙手表地址（如 88:54:8E:EB:3B:1D）；省略时自动取唯一已连接真机
//   --bdb <bdb.exe>    BDB 可执行文件路径
//   --studio <目录>    BlueOS Studio 安装目录
// 环境变量：BLUEOS_SERIAL、BLUEOS_BDB、BLUEOS_STUDIO
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

let BDB = '';
let tmpSeq = 0;
let activeChild = null;

// 管道下游提前关闭（如 `| head`）时不因 EPIPE 崩溃，并结束仍在运行的 bdb 子进程
process.stdout.on('error', (e) => {
  if (e && e.code === 'EPIPE') {
    try { if (activeChild) activeChild.kill(); } catch (err) { /* 忽略 */ }
    process.exit(0);
  }
});

const VALUE_OPTS = new Set(['--serial', '--bdb', '--studio', '--timeout', '--seconds', '--save', '--filter']);

function opt(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i === -1) return def;
  const v = process.argv[i + 1];
  return (v === undefined || v.startsWith('--')) ? '' : v;
}
function has(name) { return process.argv.includes('--' + name); }
function positionals() {
  const out = [];
  for (let i = 3; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (VALUE_OPTS.has(a)) { i++; continue; }
    if (a.startsWith('--')) continue;
    out.push(a);
  }
  return out;
}
function die(msg) { console.error('[ERR] ' + msg); process.exit(1); }

function usage() {
  console.log([
    '用法: node blueos-device.js <命令> [选项]',
    '',
    '命令:',
    '  devices [--json]                     列出真机（蓝牙 / USB）及连接状态',
    '  scan [--seconds 6]                   扫描蓝牙设备，查找手表 MAC 地址',
    '  connect [MAC]                        连接蓝牙手表（省略 MAC 时取 --serial）',
    '  install <rpk|目录> [--serial MAC]    安装 rpk 到真机；目录取最新产物',
    '  log [选项]                           查看真机实时日志（Ctrl+C 停止）',
    '',
    'log 选项:',
    '  --seconds <秒>     采集指定秒数后自动停止（默认持续输出）',
    '  --save <文件>      同时写入文件（默认覆盖，加 --append 追加）',
    '  --filter <正则>    只输出匹配的行（不区分大小写）',
    '',
    '通用选项:',
    '  --serial <MAC>     蓝牙手表地址；省略时自动取唯一已连接真机',
    '  --bdb <exe>        bdb.exe 路径（默认取 Studio 安装目录内的版本）',
    '  --studio <目录>    BlueOS Studio 安装目录（默认自动探测）',
    '  --timeout <秒>     connect（默认 25）/ install（默认 120）超时',
  ].join('\n'));
}

function findBdb() {
  const cands = [];
  for (const x of [opt('bdb', ''), process.env.BLUEOS_BDB]) if (x) cands.push(x);
  const studios = [];
  for (const x of [opt('studio', ''), process.env.BLUEOS_STUDIO,
    'E:\\BlueOSStudio', 'D:\\BlueOSStudio', 'C:\\BlueOSStudio']) {
    if (x && !studios.includes(x)) studios.push(x);
  }
  const archs = ['win32-' + process.arch, 'win32-x64', 'win32-arm64'];
  for (const s of studios) {
    for (const a of archs) {
      cands.push(path.join(s, 'resources', 'app', 'extensions', 'blueos-debugger',
        'node_modules', '@blueos', 'bdb', a, 'bdb.exe'));
    }
  }
  for (const p of cands) {
    if (fs.existsSync(p)) return p;
  }
  die('找不到 bdb.exe（BlueOS Debug Bridge）。它随 BlueOS Studio 分发；用 --bdb <路径> 或 --studio <目录> 指定');
}

// 输出落临时文件而不是管道：bdb 首次执行会自动拉起常驻服务（127.0.0.1:9900），
// 该服务会继承 stdout/stderr 句柄；用管道时 spawnSync 会一直等不到 EOF 而误判超时。
function runBdb(args, o) {
  o = o || {};
  tmpSeq++;
  const tmp = path.join(os.tmpdir(), 'blueos-bdb-' + process.pid + '-' + tmpSeq + '.out');
  let fd = -1;
  try {
    fd = fs.openSync(tmp, 'w+');
    const r = spawnSync(BDB, args, {
      stdio: ['ignore', fd, fd],
      timeout: o.timeout || 30000,
      windowsHide: true,
    });
    let out = '';
    try { out = fs.readFileSync(tmp, 'utf8'); } catch (e) { /* 读取失败按空输出处理 */ }
    const timedOut = !!(r.error && (r.error.code === 'ETIMEDOUT' || /ETIMEDOUT/i.test(r.error.message || '')));
    return { status: r.status, out: out, timedOut: timedOut, error: r.error };
  } finally {
    if (fd >= 0) try { fs.closeSync(fd); } catch (e) { /* 忽略 */ }
    // 常驻服务可能仍持有句柄导致删除失败，留在系统临时目录即可
    try { fs.unlinkSync(tmp); } catch (e) { /* 忽略 */ }
  }
}

function parseDevices(text) {
  const list = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^(\S+)\s+(bluetooth|usb)\s+(.*?)\s+(true|false)\s*$/i.exec(line.trim());
    if (m) {
      list.push({
        serial: m[1],
        type: m[2].toLowerCase(),
        name: m[3].trim(),
        connected: m[4].toLowerCase() === 'true',
      });
    }
  }
  return list;
}

function getDevices() {
  const r = runBdb(['devices'], { timeout: 15000 });
  return {
    list: parseDevices(r.out),
    raw: r.out,
    offline: /device offline/i.test(r.out),
    timedOut: r.timedOut,
    status: r.status,
  };
}

function wantedSerial() {
  return String(opt('serial', process.env.BLUEOS_SERIAL || '') || '').trim();
}

// 确保目标真机已连接：没有连接时按 --serial（或指定 serial）执行 bdb connect。
function ensureSerial(serialIn, connectTimeoutSec) {
  let serial = String(serialIn || wantedSerial() || '').trim();
  const pick = (info, s) => info.list.find(d => d.connected && (!s || d.serial.toLowerCase() === s.toLowerCase()));

  let info = getDevices();
  let dev = pick(info, serial);
  if (dev) return dev.serial;
  if (info.timedOut) die('查询设备超时（bdb devices）。可执行 bdb stop-server 后重试');

  if (!serial) {
    const online = info.list.filter(d => d.connected);
    if (online.length > 1) {
      die('检测到多台真机，请用 --serial <MAC> 指定：' +
        online.map(d => d.serial + '（' + d.name + '）').join('、'));
    }
    if (info.offline) {
      die('真机未连接。先运行 scan 找到手表 MAC，再执行 connect <MAC>；' +
        '完整命令加 --serial <MAC> 可自动连接');
    }
    die('未检测到已连接的真机。运行 scan 查找手表 MAC，再执行 connect <MAC>');
  }

  const ct = Math.max(5, Number(connectTimeoutSec) || 25);
  const c = runBdb(['connect', serial], { timeout: ct * 1000 });
  if (c.timedOut) die('连接真机超时（' + serial + '，' + ct + 's）。确认手表蓝牙已开启且在附近');
  if (!/Connected to device/i.test(c.out)) {
    die('连接真机失败（' + serial + '）：' + (c.out.trim() || ('exit ' + c.status)));
  }
  info = getDevices();
  dev = pick(info, serial);
  if (!dev) die('已发送连接请求，但设备列表中未找到 ' + serial + '：' + (info.raw.trim() || '(空)'));
  return dev.serial;
}

function cmdDevices() {
  const info = getDevices();
  if (info.timedOut) die('查询设备超时（bdb devices）。可执行 bdb stop-server 后重试');
  if (has('json')) {
    console.log(JSON.stringify({ offline: info.offline, devices: info.list }, null, 2));
    return;
  }
  if (!info.list.length) {
    if (info.offline) {
      console.log('未连接真机（bdb 服务在线，设备离线）。运行 scan 查找手表 MAC，再执行 connect <MAC>。');
    } else {
      console.log('没有真机。');
    }
    if (info.raw.trim()) console.log(info.raw.trim());
    return;
  }
  console.log('Sn\tType\tName\tConnected');
  for (const d of info.list) {
    console.log([d.serial, d.type, d.name, d.connected].join('\t'));
  }
}

function cmdScan() {
  const secs = Math.max(1, Number(opt('seconds', 6)) || 6);
  return new Promise((resolve) => {
    const ch = spawn(BDB, ['scan-blt-device'], { windowsHide: true });
    activeChild = ch;
    let buf = '';
    ch.stdout.on('data', d => { buf += d.toString('utf8'); });
    ch.stderr.on('data', d => { buf += d.toString('utf8'); });
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { ch.kill(); } catch (e) { /* 已退出 */ }
      setTimeout(() => {
        const lines = buf.replace(/\r/g, '').split(/\r?\n/);
        const rows = [];
        for (const l of lines) {
          if (!l.trim()) continue;
          const m = /^(.*?)\s+([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})\s*$/.exec(l.trim());
          if (m) rows.push({ name: m[1].trim(), serial: m[2].toUpperCase() });
        }
        if (has('json')) {
          console.log(JSON.stringify(rows, null, 2));
        } else if (!rows.length) {
          console.log('未扫描到蓝牙设备（' + secs + 's）。确认手表蓝牙已开启，可加 --seconds 增加扫描时间');
          if (buf.trim()) console.log(buf.trim());
        } else {
          console.log('蓝牙设备（' + rows.length + ' 个，' + secs + 's）：');
          for (const r of rows) console.log('  ' + r.serial + '\t' + (r.name || '(未知)'));
          console.log('手表的 MAC 形如上面的地址；连接：node blueos-device.js connect <MAC>');
        }
        resolve();
      }, 200);
    };
    const timer = setTimeout(finish, secs * 1000);
    ch.on('error', (e) => {
      clearTimeout(timer);
      if (done) return;
      done = true;
      console.error('[ERR] 无法执行 bdb：' + e.message);
      process.exitCode = 1;
      resolve();
    });
    ch.on('exit', () => { clearTimeout(timer); finish(); });
  });
}

function cmdConnect() {
  const pos = positionals();
  const serial = String(pos[0] || wantedSerial()).trim();
  if (!serial) die('用法: node blueos-device.js connect <MAC>（或 --serial <MAC>）');
  const ct = Math.max(5, Number(opt('timeout', 25)) || 25);
  const r = runBdb(['connect', serial], { timeout: ct * 1000 });
  if (r.out.trim()) console.log(r.out.replace(/\r/g, '').trimEnd());
  if (r.timedOut) die('连接超时（' + serial + '，' + ct + 's）。确认手表蓝牙已开启且在附近');
  if (!/Connected to device/i.test(r.out)) {
    die('连接失败（' + serial + '）：' + (r.out.trim() || ('exit ' + r.status)));
  }
}

// 输入可以是 rpk/rpks 文件，也可以是目录（在其下找最新产物；同批次存在 .rpks 时优先 .rpks）
function resolveTarget(input) {
  if (!input) die('缺少 rpk 路径或目录。用法: node blueos-device.js install <rpk|目录>');
  const abs = path.resolve(input);
  if (!fs.existsSync(abs)) die('路径不存在：' + abs);
  const st = fs.statSync(abs);
  if (st.isFile()) return { file: abs, size: st.size };

  const found = [];
  const walk = (dir, depth) => {
    if (depth > 6) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const q = path.join(dir, e.name);
      if (e.isDirectory()) { walk(q, depth + 1); continue; }
      if (!/\.rpks?$/i.test(e.name)) continue;
      try {
        const s = fs.statSync(q);
        found.push({ file: q, size: s.size, mtime: s.mtimeMs, rpks: /\.rpks$/i.test(e.name) });
      } catch (e) { /* 跳过不可访问的文件 */ }
    }
  };
  walk(abs, 0);
  if (!found.length) die('目录下没有 .rpk / .rpks 产物：' + abs + '（先用 blueos-build.js 构建）');

  const newest = found.slice().sort((a, b) => b.mtime - a.mtime)[0];
  const twin = found.find(f => f.rpks && path.dirname(f.file) === path.dirname(newest.file) &&
    Math.abs(f.mtime - newest.mtime) < 5000);
  return twin || newest;
}

function cmdInstall() {
  const target = resolveTarget(positionals()[0]);
  const serial = ensureSerial('', 25);
  const tmo = Math.max(5, Number(opt('timeout', 120)) || 120);
  console.log('[device] ' + target.file + '（' + target.size + ' B）→ ' + serial);
  const r = runBdb(['-s', serial, 'install', target.file], { timeout: tmo * 1000 });
  const out = r.out.replace(/\r/g, '');
  if (out.trim()) process.stdout.write(out.trimEnd() + '\n');
  if (r.timedOut) {
    die('安装超时（' + tmo + 's）。确认手表可用；若 bdb 状态异常，可先执行 bdb stop-server 后重试');
  }
  if (/device offline/i.test(out)) die('真机离线：' + serial + '（先执行 connect ' + serial + '）');
  // bdb 的退出码不可靠：文件不存在等错误也可能以 0 退出，必须看输出里的 completed
  if (r.status !== 0) die('安装失败（exit ' + r.status + '）');
  if (/^Error:/mi.test(out) || !/completed/i.test(out)) {
    die('安装未完成：' + (out.trim().split(/\r?\n/).slice(-1)[0] || '无输出'));
  }
  console.log('[OK] 已安装到真机 ' + serial);
}

function cmdLog() {
  const serial = ensureSerial('', 25);
  const secs = Math.max(0, Number(opt('seconds', 0)) || 0);
  const save = opt('save', '');
  const fstr = opt('filter', '');
  let re = null;
  if (fstr) {
    try { re = new RegExp(fstr, 'i'); } catch (e) { die('--filter 正则无效：' + e.message); }
  }
  const append = has('append');
  let ws = null;
  if (save) {
    const abs = path.resolve(save);
    try {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      ws = fs.createWriteStream(abs, { flags: append ? 'a' : 'w' });
    } catch (e) { die('无法写入 ' + abs + '：' + e.message); }
  }

  return new Promise((resolve) => {
    const ch = spawn(BDB, ['-s', serial, 'blog'], { windowsHide: true });
    let buf = '';
    let total = 0, kept = 0;
    let stopping = false;
    let timer = null;
    let finished = false;

    const emit = (line) => {
      total++;
      if (re && !re.test(line)) return;
      kept++;
      process.stdout.write(line + '\n');
      if (ws) ws.write(line + '\n');
    };
    const flush = () => {
      if (!buf) return;
      const rest = buf.replace(/\r$/, '');
      buf = '';
      emit(rest);
    };
    const stop = () => {
      if (stopping) return;
      stopping = true;
      if (timer) clearTimeout(timer);
      try { ch.kill(); } catch (e) { /* 已退出 */ }
    };
    const finish = (code) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      flush();
      const offCtrl = () => {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGBREAK', stop);
      };
      offCtrl();
      if (!stopping && ((code && code !== 0) || offline)) process.exitCode = 1;
      if (offline && !stopping) console.error('[ERR] 真机离线：' + serial + '（先执行 connect ' + serial + '）');
      const done = () => {
        const tail = '（' + total + ' 行' + (re ? '，命中 ' + kept + ' 行' : '') + '）' +
          (save ? '，已保存 ' + path.resolve(save) : '');
        if (!stopping || code) {
          console.error('[device] 日志采集结束' + tail);
        } else {
          console.error('[device] 日志已停止' + tail);
        }
        resolve();
      };
      if (ws) ws.end(done); else done();
    };

    ch.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        emit(line);
      }
    });
    ch.stderr.on('data', (d) => { buf += d.toString('utf8'); });
    ch.on('error', (e) => {
      console.error('[ERR] 无法执行 bdb：' + e.message);
      process.exitCode = 1;
      finish(1);
    });
    ch.on('exit', (code) => finish(code));

    process.once('SIGINT', stop);
    process.once('SIGBREAK', stop);
    if (secs > 0) timer = setTimeout(stop, secs * 1000);
  });
}

async function main() {
  const cmd = process.argv[2];
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    usage();
    return;
  }
  const cmds = new Set(['devices', 'scan', 'connect', 'install', 'log']);
  if (!cmds.has(cmd)) die('未知命令：' + cmd + '（node blueos-device.js help 查看用法）');

  BDB = findBdb();
  if (cmd === 'devices') { cmdDevices(); return; }
  if (cmd === 'scan') { await cmdScan(); return; }
  if (cmd === 'connect') { cmdConnect(); return; }
  if (cmd === 'install') { cmdInstall(); return; }
  if (cmd === 'log') { await cmdLog(); return; }
}

main().catch((e) => die(e && e.message ? e.message : String(e)));
