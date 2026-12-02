#!/usr/bin/env node
/**
 * 搜索引擎收录提交脚本
 *
 * 用法：
 *   node website/tools/seo-submit.mjs check      # 检查 robots / sitemap / 密钥 / 站点验证状态
 *   node website/tools/seo-submit.mjs indexnow   # 提交到 IndexNow（Bing / Yandex / Seznam / Naver）
 *   node website/tools/seo-submit.mjs baidu      # 提交到百度普通收录（需要 BAIDU_TOKEN）
 *   node website/tools/seo-submit.mjs google     # 提交 sitemap 到 Google Search Console（需要服务账号）
 *   node website/tools/seo-submit.mjs all        # 依次执行以上三项
 *
 * 凭证（只放在环境变量或本地未提交文件里）：
 *   BAIDU_TOKEN                     百度搜索资源平台「普通收录」的 token
 *   GOOGLE_SERVICE_ACCOUNT_JSON     Google 服务账号 JSON 内容（CI 用）
 *   GOOGLE_SERVICE_ACCOUNT_FILE     服务账号 JSON 文件路径（本地用）
 *
 * 说明：
 *   - IndexNow 无需注册账号，但要求站点根目录能访问密钥文件；
 *   - 百度普通收录要求站点已在百度搜索资源平台验证；
 *   - Google 已下线 sitemap ping，只能通过 Search Console API 提交，
 *     需要把服务账号加为对应资源的「所有者」；
 *   - 360 / 搜狗 暂无稳定公开接口，脚本会在 check 里给出人工入口。
 */

import { readFileSync, existsSync } from 'node:fs';
import { createSign } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, '..');
const CONFIG_FILE = path.join(WEB_ROOT, 'seo-submit.config.json');

const C = {
  gray: (s) => `\x1b[90m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
};

function log(msg = '') {
  console.log(msg);
}

function ok(msg) {
  log(`${C.green('✓')} ${msg}`);
}

function info(msg) {
  log(`${C.yellow('·')} ${msg}`);
}

function bad(msg) {
  process.exitCode = 1;
  log(`${C.red('✗')} ${msg}`);
}

function loadConfig() {
  if (!existsSync(CONFIG_FILE)) {
    console.error(`找不到配置文件：${CONFIG_FILE}`);
    process.exit(1);
  }
  return JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
}

const config = loadConfig();
const origin = config.origin.replace(/\/$/, '');
const sitemapUrl = origin + (config.sitemap || '/sitemap.xml');

async function fetchText(url, init) {
  const res = await fetch(url, { redirect: 'follow', ...init });
  return { res, text: await res.text() };
}

/** 优先读本地 sitemap，保证提交的是即将/已经部署的内容 */
async function loadUrls() {
  const localPath = path.join(WEB_ROOT, (config.sitemap || '/sitemap.xml').replace(/^\//, ''));
  let xml;
  if (existsSync(localPath)) {
    xml = readFileSync(localPath, 'utf8');
  } else {
    const { res, text } = await fetchText(sitemapUrl);
    if (!res.ok) throw new Error(`读取 sitemap 失败：HTTP ${res.status} ${sitemapUrl}`);
    xml = text;
  }
  const urls = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1].trim());
  if (!urls.length) throw new Error('sitemap 里没有找到 URL');
  return urls;
}

async function submitIndexNow(urls) {
  const { key, keyLocation } = config.indexnow || {};
  if (!key || !keyLocation) return bad('未配置 indexnow.key / keyLocation');

  const { res: keyRes, text: keyBody } = await fetchText(keyLocation);
  if (!keyRes.ok || keyBody.trim() !== key) {
    return bad(
      `IndexNow 密钥文件未就绪：${keyLocation}\n` +
        `  期望内容：${key}\n` +
        `  实际：HTTP ${keyRes.status} ${JSON.stringify(keyBody.trim().slice(0, 80))}\n` +
        `  请先把网站目录里的 ${path.basename(keyLocation)} 部署到站点根目录。`
    );
  }

  const { res, text } = await fetchText('https://api.indexnow.org/indexnow', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      host: new URL(origin).host,
      key,
      keyLocation,
      urlList: urls,
    }),
  });

  if (res.status === 200 || res.status === 202) {
    ok(`IndexNow 已提交 ${urls.length} 条 URL（HTTP ${res.status}）`);
  } else {
    bad(`IndexNow 提交失败：HTTP ${res.status} ${text.slice(0, 300)}`);
  }
}

async function submitBaidu(urls) {
  const token = process.env.BAIDU_TOKEN || (config.baidu && config.baidu.token);
  if (!config.baidu || config.baidu.enabled === false) return info('百度提交已在配置中关闭');
  if (!token) {
    return info('跳过百度：未设置 BAIDU_TOKEN（百度搜索资源平台 → 普通收录 → token）');
  }

  // 百度接口的 site 参数要传不带协议的主机名（传 https:// 会返回 400 site init fail）
  const endpoint =
    'http://data.zz.baidu.com/urls?site=' +
    encodeURIComponent(new URL(origin).host) +
    '&token=' +
    encodeURIComponent(token);

  const { res, text } = await fetchText(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: urls.join('\n'),
  });

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return bad(`百度返回非 JSON：HTTP ${res.status} ${text.slice(0, 200)}`);
  }

  if (!res.ok || data.error) {
    const tips = {
      400: 'site 与 token 不匹配，或站点未在百度搜索资源平台验证',
      401: 'token 无效',
      403: 'token 权限不足',
      404: '接口不存在，检查 site 参数',
      429: '推送配额已用完',
    };
    return bad(`百度提交失败：HTTP ${res.status} ${tips[res.status] || ''} ${text.slice(0, 200)}`);
  }

  ok(`百度已提交 ${data.success || 0} 条 URL，剩余配额 ${data.remain ?? '未知'}`);
  if (data.not_same_site) info(`非本站 URL ${data.not_same_site} 条`);
  if (data.not_valid) info(`不合法 URL ${data.not_valid} 条`);
}

function loadServiceAccount() {
  const inline = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (inline) {
    try {
      return JSON.parse(inline);
    } catch {
      throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON 不是合法 JSON');
    }
  }
  const fileFromEnv = process.env.GOOGLE_SERVICE_ACCOUNT_FILE;
  const fileFromConfig = config.google && config.google.serviceAccountFile;
  const candidate = fileFromEnv
    ? path.resolve(fileFromEnv)
    : fileFromConfig
      ? path.resolve(WEB_ROOT, fileFromConfig)
      : null;
  if (candidate && existsSync(candidate)) {
    return JSON.parse(readFileSync(candidate, 'utf8'));
  }
  return null;
}

function b64url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=+$/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

async function googleAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/webmasters',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  );
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  signer.end();
  const signature = b64url(signer.sign(sa.private_key));
  const assertion = `${header}.${claims}.${signature}`;

  const { res, text } = await fetchText('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  if (!res.ok) throw new Error(`Google 访问令牌获取失败：HTTP ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text).access_token;
}

async function submitGoogle() {
  if (!config.google || config.google.enabled === false) return info('Google 提交已在配置中关闭');

  const sa = loadServiceAccount();
  if (!sa) {
    return info(
      '跳过 Google：未配置服务账号。\n' +
        '  1) 在 Google Cloud 创建服务账号并启用 Search Console API；\n' +
        '  2) 把服务账号邮箱加为 Search Console 资源的「所有者」；\n' +
        '  3) 设置 GOOGLE_SERVICE_ACCOUNT_FILE 指向 JSON 文件后重跑。'
    );
  }

  const property = (config.google.property || origin + '/').replace(/\/?$/, '/');
  const token = await googleAccessToken(sa);
  const endpoint =
    'https://www.googleapis.com/webmasters/v3/sites/' +
    encodeURIComponent(property) +
    '/sitemaps/' +
    encodeURIComponent(sitemapUrl);

  const { res, text } = await fetchText(endpoint, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}` },
  });

  if (res.ok) {
    ok(`Google Search Console 已提交 sitemap：${sitemapUrl}`);
  } else {
    bad(`Google 提交失败：HTTP ${res.status} ${text.slice(0, 300)}`);
  }
}

const MANUAL = [
  ['360 搜索', 'https://info.so.com/site_submit.html'],
  ['搜狗搜索', 'https://zhanzhang.sogou.com/index.php/sitemap/index'],
  ['神马搜索', 'https://zhanzhang.sm.cn/'],
];

async function check() {
  log(C.bold(`\n站点：${origin}\n`));

  // robots.txt
  try {
    const { res, text } = await fetchText(origin + '/robots.txt');
    if (res.ok) {
      ok(`robots.txt HTTP ${res.status}`);
      const declared = [...text.matchAll(/^Sitemap:\s*(\S+)/gim)].map((m) => m[1]);
      if (declared.length) declared.forEach((s) => log(`    Sitemap: ${s}`));
      else info('robots.txt 未声明 Sitemap');
      if (!declared.some((s) => s.replace(/\/$/, '') === sitemapUrl)) {
        info(`robots.txt 未声明当前 sitemap：${sitemapUrl}`);
      }
    } else {
      bad(`robots.txt HTTP ${res.status}`);
    }
  } catch (e) {
    bad(`robots.txt 请求失败：${e.message}`);
  }

  // sitemap.xml
  let urls = [];
  try {
    const { res, text } = await fetchText(sitemapUrl);
    if (res.ok) {
      urls = [...text.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1].trim());
      ok(`sitemap HTTP ${res.status}，${urls.length} 条 URL`);
    } else {
      bad(`sitemap HTTP ${res.status}`);
    }
  } catch (e) {
    bad(`sitemap 请求失败：${e.message}`);
  }

  // IndexNow 密钥
  const keyLocation = config.indexnow && config.indexnow.keyLocation;
  let keyReady = false;
  if (keyLocation) {
    try {
      const { res, text } = await fetchText(keyLocation);
      keyReady = res.ok && text.trim() === config.indexnow.key;
      if (keyReady) ok(`IndexNow 密钥文件可访问：${keyLocation}`);
      else bad(`IndexNow 密钥文件不可用：HTTP ${res.status} ${keyLocation}`);
    } catch (e) {
      bad(`IndexNow 密钥文件请求失败：${e.message}`);
    }
  }

  // 站点验证标记
  try {
    const { text } = await fetchText(origin + '/');
    const patterns = [
      ['Google', /google-site-verification/i],
      ['百度', /baidu-site-verification/i],
      ['Bing', /msvalidate\.01/i],
      ['搜狗', /sogou-site-verification/i],
      ['360', /360-site-verification/i],
    ];
    const found = patterns.filter(([, re]) => re.test(text)).map(([name]) => name);
    if (found.length) log(`\n首页检测到验证标记：${found.join('、')}`);
    else info('首页未检测到 meta 验证标记（如使用 DNS / 文件验证可忽略）');
  } catch (e) {
    info(`首页读取失败：${e.message}`);
  }

  log('\n提交能力：');
  log(`  IndexNow：${keyReady ? C.green('就绪') : C.red('待部署密钥文件')}`);
  log(`  百度：${process.env.BAIDU_TOKEN ? C.green('已配置 token') : C.yellow('缺少 BAIDU_TOKEN')}`);
  log(`  Google：${(config.google && config.google.enabled !== false) ? (loadServiceAccount() ? C.green('已配置服务账号') : C.yellow('缺少服务账号')) : C.gray('已关闭')}`);

  log('\n需要人工一次的入口（无稳定公开接口）：');
  MANUAL.forEach(([name, url]) => log(`  ${name}：${url}`));
  log('');
}

async function main() {
  const cmd = (process.argv[2] || 'check').toLowerCase();
  if (cmd === 'check') return check();

  const urls = await loadUrls();
  info(`读取到 ${urls.length} 条 URL，站点 ${origin}`);

  if (cmd === 'indexnow') return submitIndexNow(urls);
  if (cmd === 'baidu') return submitBaidu(urls);
  if (cmd === 'google') return submitGoogle();
  if (cmd === 'all') {
    await submitIndexNow(urls);
    await submitBaidu(urls);
    await submitGoogle();
    return;
  }

  console.error(`未知命令：${cmd}\n可用命令：check | indexnow | baidu | google | all`);
  process.exit(1);
}

main().catch((err) => {
  bad(err.message);
});
