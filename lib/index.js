// local-skills：技能管理器。列出本机所有技能根目录里的技能，支持搜索、
// 查看正文、一键停用 / 启用（移进根目录的 .off/ 再移回来，随时可还原）。
import { readdirSync, readFileSync, statSync, mkdirSync, renameSync, existsSync, writeFileSync, realpathSync, rmSync } from 'node:fs'
import { join, dirname, resolve, basename } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const name = 'local-skills'

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const AGENTS_HOME = process.env.DSH_AGENTS_HOME || join(homedir(), '.agents')
const DATA_DIR = join(DSH_HOME, 'dsh-go', 'plugin-data', 'local-skills')
const STATE_FILE = join(DATA_DIR, 'state.json')

const OFF = '.off'
const TTL = 8000
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const UPDATE_DIR = join(DATA_DIR, 'updates')
const RUNNER = fileURLToPath(new URL('./update-runner.mjs', import.meta.url))
const MAX_BODY = 1800
const BODY_PAGE = 2200   // 详情正文每页字数（留足 32 KiB 数据预算给中文）
const DESC_MAX = 1200    // frontmatter description 的展示上限，超出走「复制全文」
const PAGE = 25

const cache = { at: 0, data: null }
const picked = new Map()   // `${panel}:${sessionId}` → path
const viewState = new Map() // `${panel}:${sessionId}` → { filter, query }

// ── 状态文件：只存自定义技能目录，停用状态由 .off/ 决定 ──────────────────
function readState() {
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    return { roots: Array.isArray(raw?.roots) ? raw.roots.filter((x) => typeof x === 'string') : [] }
  } catch { return { roots: [] } }
}
function writeState(next) {
  try { mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 }) } catch {}
  try { writeFileSync(STATE_FILE, JSON.stringify(next, null, 2), { mode: 0o600 }) } catch {}
  return next
}

function findProjectRoot(start) {
  let dir = resolve(start)
  for (let i = 0; i < 12; i++) {
    for (const mark of ['.git', '.dsh', '.agents']) {
      if (existsSync(join(dir, mark))) return dir
    }
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return process.cwd()
}

function roots() {
  const proj = findProjectRoot(process.cwd())
  const list = [
    { path: join(proj, '.dsh', 'skills'), source: 'project-dsh', rank: 100 },
    { path: join(proj, '.agents', 'skills'), source: 'project-agents', rank: 200 },
  ]
  for (const p of readState().roots) list.push({ path: p, source: 'custom', rank: 300 })
  list.push({ path: join(DSH_HOME, 'skills'), source: 'user-dsh', rank: 400, skipSystem: true })
  list.push({ path: join(AGENTS_HOME, 'skills'), source: 'user-agents', rank: 500 })
  if (process.env.DSH_BUNDLED_SKILL_DIR) {
    list.push({ path: process.env.DSH_BUNDLED_SKILL_DIR, source: 'bundled', rank: 600, locked: true })
  }
  // 同一个真实目录可能通过多个来源命中（例如项目根就是 ~）：只保留 rank 最小的一条
  const seen = new Set()
  const out = []
  for (const r of list) {
    let real = r.path
    try { real = realpathSync(r.path) } catch {}
    if (seen.has(real)) continue
    seen.add(real)
    out.push(r)
  }
  return out
}

// ── frontmatter（只取 name / description / whenToUse，够用且不引依赖）───────
function stripQuotes(s) {
  const v = String(s).trim()
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1)
  return v
}
function parseFrontmatter(raw) {
  const text = String(raw).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (!text.startsWith('---\n')) return null
  const end = text.indexOf('\n---', 3)
  if (end < 0) return null
  const head = text.slice(4, end)
  const body = text.slice(text.indexOf('\n', end + 1) + 1)
  const lines = head.split('\n')
  const out = {}
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(lines[i])
    if (!m) continue
    const key = m[1]
    let rest = m[2]
    const block = /^[|>][+-]?$/.test(rest.trim())
    if (block || rest.trim() === '') {
      const indent = []
      let j = i + 1
      for (; j < lines.length; j++) {
        const l = lines[j]
        if (l.trim() !== '' && !/^[ \t]/.test(l)) break
        indent.push(l)
      }
      if (block && indent.length) {
        const min = Math.min(...indent.filter((l) => l.trim()).map((l) => l.match(/^[ \t]*/)[0].length))
        const cut = indent.map((l) => l.slice(min))
        out[key] = rest.trim().startsWith('>')
          ? cut.join('\n').replace(/\n{2,}/g, '\u0000').replace(/\n/g, ' ').replace(/\u0000/g, '\n').trim()
          : cut.join('\n').trim()
        i = j - 1
        continue
      }
      if (rest.trim() === '' && indent.some((l) => l.trim())) {
        out[key] = stripQuotes(indent.map((l) => l.trim()).join(' '))
        i = j - 1
        continue
      }
    }
    out[key] = stripQuotes(rest)
  }
  return { data: out, body: body.trim() }
}

function readSkillFile(file) {
  let raw = ''
  try { raw = readFileSync(file, 'utf8') } catch { return null }
  const parsed = parseFrontmatter(raw)
  if (!parsed) return { error: '没有 YAML frontmatter' }
  const nm = typeof parsed.data.name === 'string' ? parsed.data.name.trim() : ''
  const de = typeof parsed.data.description === 'string' ? parsed.data.description.trim() : ''
  if (!nm || !de) return { error: 'frontmatter 缺 name 或 description' }
  if (!NAME_RE.test(nm)) return { error: `名字不合规：${nm}` }
  const rel = readRelease(join(dirname(file), 'skill-release.json'))
  return {
    name: nm,
    description: de,
    whenToUse: typeof parsed.data.whenToUse === 'string' ? parsed.data.whenToUse.trim() : '',
    body: parsed.body,
    size: raw.length,
    version: rel?.version || null,
    updateUrl: rel?.updateManifestUrl || null,
    repo: rel?.source?.repository || null,
  }
}

/** 读技能目录里的发布记录（没有就返回 null，该技能不支持在线更新）。 */
function readRelease(file) {
  try {
    const r = JSON.parse(readFileSync(file, 'utf8'))
    if (!r || typeof r !== 'object') return null
    if (!r.version || !r.updateManifestUrl) return null
    return r
  } catch { return null }
}

// ── 扫描 ───────────────────────────────────────────────────────────────────
function scanRoot(root) {
  const found = []
  const entries = []
  try {
    for (const ent of readdirSync(root.path, { withFileTypes: true })) {
      if (root.skipSystem && ent.name === '.system') continue
      entries.push(ent)
    }
  } catch { return found }
  entries.sort((a, b) => a.name.localeCompare(b.name))

  const collect = (dir, enabled) => {
    for (const ent of dir) {
      let file = ''
      let kind = ''
      if (ent.isDirectory()) {
        const cand = join(root.path, enabled ? ent.name : join(OFF, ent.name), 'SKILL.md')
        if (!existsSync(cand)) continue
        file = cand
        kind = 'dir'
      } else if (ent.isFile() && ent.name.endsWith('.md')) {
        file = join(root.path, enabled ? ent.name : join(OFF, ent.name))
        kind = 'file'
      } else continue
      const parsed = readSkillFile(file)
      if (!parsed) continue
      const dirPath = kind === 'dir' ? dirname(file) : root.path
      found.push({
        ...parsed,
        ok: !parsed.error,
        error: parsed.error || null,
        source: root.source,
        rank: root.rank,
        locked: !!root.locked,
        enabled,
        kind,
        root: root.path,
        file,
        dir: dirPath,
        entry: kind === 'dir' ? ent.name : ent.name,
      })
    }
  }
  collect(entries, true)
  try {
    const offDir = readdirSync(join(root.path, OFF), { withFileTypes: true })
    offDir.sort((a, b) => a.name.localeCompare(b.name))
    collect(offDir, false)
  } catch {}
  return found
}

function scan() {
  if (cache.data && Date.now() - cache.at < TTL) return cache.data
  const all = []
  const usedRoots = []
  for (const root of roots()) {
    if (!existsSync(root.path)) continue
    try { if (!statSync(root.path).isDirectory()) continue } catch { continue }
    usedRoots.push({ path: root.path, source: root.source, locked: !!root.locked })
    all.push(...scanRoot(root))
  }
  // 同名技能的重复情况（靠前 rank 生效）
  const byName = new Map()
  for (const s of all) {
    if (!s.name) continue
    if (!byName.has(s.name)) byName.set(s.name, [])
    byName.get(s.name).push(s)
  }
  for (const [, group] of byName) {
    if (group.length > 1) for (const s of group) s.dup = group.length
  }
  const data = { at: Date.now(), skills: all, roots: usedRoots }
  cache.data = data
  cache.at = Date.now()
  return data
}

/** 只数条目，不读正文：状态条每 60 秒跑一次，不值得解析 100+ 个文件。 */
const isEn = (loc) => String(loc || '').toLowerCase().startsWith('en')
const t = (loc, zh, en) => (isEn(loc) ? en : zh)
const clip = (s, n) => {
  const arr = Array.from(String(s ?? ''))
  return arr.length > n ? `${arr.slice(0, n - 1).join('')}…` : arr.join('')
}
const SOURCE_LABEL = {
  'project-dsh': { zh: '项目 .dsh', en: 'project .dsh' },
  'project-agents': { zh: '项目 .agents', en: 'project .agents' },
  custom: { zh: '自定义', en: 'custom' },
  'user-dsh': { zh: '用户 ~/.dsh', en: 'user ~/.dsh' },
  'user-agents': { zh: '用户 ~/.agents', en: 'user ~/.agents' },
  bundled: { zh: '内置', en: 'bundled' },
}

function viewOf(panel, sessionId) {
  const key = `${panel}:${sessionId ?? 'global'}`
  if (!viewState.has(key)) viewState.set(key, { filter: 'all', query: '', bodyPage: 0 })
  return viewState.get(key)
}

function selectedSkill(sessionId) {
  const key = `detail:${sessionId ?? 'global'}`
  const path = picked.get(key)
  const { skills } = scan()
  if (path) {
    const hit = skills.find((s) => s.file === path) || skills.find((s) => s.dir === path)
    if (hit) return hit
  }
  return null
}

function shapeList(sessionId, loc) {
  const { skills, roots: usedRoots } = scan()
  const st = viewOf('skills', sessionId)
  if (st.page === undefined) st.page = 0
  const q = st.query.trim().toLowerCase()
  let rows = skills.filter((s) => {
    if (st.filter === 'on' && !s.enabled) return false
    if (st.filter === 'off' && s.enabled) return false
    if (st.filter === 'dup' && !s.dup) return false
    if (st.filter === 'bad' && s.ok) return false
    if (!q) return true
    return `${s.name} ${s.description} ${s.source}`.toLowerCase().includes(q)
  })
  const pages = Math.max(1, Math.ceil(rows.length / PAGE))
  if (st.page >= pages) st.page = pages - 1
  if (st.page < 0) st.page = 0
  const slice = rows.slice(st.page * PAGE, st.page * PAGE + PAGE)
  const total = skills.length
  const on = skills.filter((s) => s.enabled && s.ok).length
  const off = skills.filter((s) => !s.enabled).length
  const bad = skills.filter((s) => !s.ok).length
  const dup = skills.filter((s) => s.dup).length

  return {
    totals: [
      { label: t(loc, '技能', 'Skills'), value: String(total) },
      { label: t(loc, '启用', 'On'), value: String(on), tone: 'good' },
      { label: t(loc, '停用', 'Off'), value: String(off), tone: off ? 'warn' : 'muted' },
    ],
    filter: st.filter,
    filterOptions: [
      { label: t(loc, '全部', 'All'), value: 'all' },
      { label: t(loc, '启用', 'On'), value: 'on' },
      { label: t(loc, '停用', 'Off'), value: 'off' },
      { label: t(loc, '重复', 'Dup'), value: 'dup' },
      { label: t(loc, '解析失败', 'Broken'), value: 'bad' },
    ],
    draftQuery: st.query,
    items: slice.map((s) => ({
      title: `${s.enabled ? '' : '停 · '}${s.name}`,
      subtitle: clip(s.ok ? s.description : s.error, 58),
      trailing: [
        s.version ? `v${s.version}` : '',
        s.dup ? t(loc, `重复 ${s.dup}`, `dup ${s.dup}`) : t(loc, SOURCE_LABEL[s.source]?.zh || s.source, SOURCE_LABEL[s.source]?.en || s.source),
      ].filter(Boolean).join(' · '),
      tone: !s.ok ? 'bad' : s.enabled ? undefined : 'warn',
      action: { id: 'open', args: { k: s.file } },
    })),
    pageText: t(loc, `第 ${st.page + 1}/${pages} 页 · 共 ${rows.length} 条`, `Page ${st.page + 1}/${pages} · ${rows.length} total`),
    summary: t(
      loc,
      `重复 ${dup} · 解析失败 ${bad} · 目录 ${usedRoots.length} 个`,
      `dup ${dup} · broken ${bad} · ${usedRoots.length} roots`,
    ),
    rootsText: usedRoots.map((r) => `${t(loc, SOURCE_LABEL[r.source]?.zh || r.source, SOURCE_LABEL[r.source]?.en || r.source)}：${r.path}${r.locked ? t(loc, ' · 只读', ' · read-only') : ''}`).join('\n'),
    totalRaw: total, onRaw: on,
  }
}

/** 列表面板的完整数据（emit / patch 共用）。 */
function listData(sessionId, loc) {
  const shaped = shapeList(sessionId, loc)
  const state = readState()
  const vs = viewOf('skills', sessionId)
  return {
    totals: shaped.totals,
    filterOptions: shaped.filterOptions,
    filter: shaped.filter,
    draftQuery: shaped.draftQuery,
    items: shaped.items,
    pageText: shaped.pageText,
    summary: shaped.summary,
    rootsText: shaped.rootsText || t(loc, '没找到任何技能目录', 'No skill roots found'),
    customOptions: state.roots.map((p, i) => ({ label: clip(p, 40), value: `${i}` })),
    customSelected: vs.customRoot === undefined ? null : String(vs.customRoot),
    hasCustom: state.roots.length > 0,
  }
}

// ── 在线更新：跑独立进程，插件轮询状态文件 ─────────────────────────────
const PHASE_TEXT = {
  fetch: { zh: '读取更新清单', en: 'Fetching manifest' },
  download: { zh: '下载中', en: 'Downloading' },
  unpack: { zh: '解压', en: 'Unpacking' },
  apply: { zh: '写入技能目录', en: 'Applying' },
  done: { zh: '已完成', en: 'Done' },
  uptodate: { zh: '已是最新版', en: 'Up to date' },
  error: { zh: '失败', en: 'Failed' },
}

function updFile(skillId) {
  return join(UPDATE_DIR, `${String(skillId).replace(/[^a-z0-9._-]/gi, '_')}.json`)
}

function readUpd(skillId) {
  try { return JSON.parse(readFileSync(updFile(skillId), 'utf8')) || null } catch { return null }
}

/** 当前技能更新进度 → 视图字段。 */
function updateView(sessionId) {
  const s = selectedSkill(sessionId)
  if (!s || !s.version) {
    return { updPct: 0, updLabel: '', updNote: '', updTone: 'muted' }
  }
  const st = readUpd(s.name)
  if (!st) {
    return { updPct: 0, updLabel: t(null, `当前 v${s.version}`, `v${s.version}`), updNote: '', updTone: 'muted' }
  }
  if (st.phase === 'error') {
    return { updPct: st.pct ?? 0, updLabel: t(null, '更新失败', 'Update failed'), updNote: String(st.error || '').slice(0, 120), updTone: 'bad' }
  }
  if (st.phase === 'uptodate') {
    return { updPct: 100, updLabel: t(null, `已是最新版 v${st.latest}`, `v${st.latest} is latest`), updNote: '', updTone: 'good' }
  }
  if (st.phase === 'done') {
    return {
      updPct: 100,
      updLabel: t(null, `已更新 v${st.from} → v${st.to}`, `v${st.from} → v${st.to}`),
      updNote: String(st.summary || '').slice(0, 110),
      updTone: 'good',
    }
  }
  const ph = PHASE_TEXT[st.phase] || { zh: st.phase, en: st.phase }
  const mb = st.received ? `${(st.received / 1048576).toFixed(1)}${st.total ? `/${(st.total / 1048576).toFixed(1)}` : ''} MB` : ''
  return {
    updPct: st.pct ?? 0,
    updLabel: `${t(null, ph.zh, ph.en)}${st.pct ? ` ${st.pct}%` : ''}`,
    updNote: s.version && st.latest ? `${t(null, '本地', 'local')} v${s.version} → v${st.latest} ${mb}` : mb,
    updTone: 'info',
  }
}

/** 启动独立更新进程（不阻塞，60 秒 pending 上限与它无关）。 */
function startUpdate(skill, sessionId) {
  if (!skill.updateUrl) return { toast: '这个技能没配置更新源' }
  mkdirSync(UPDATE_DIR, { recursive: true, mode: 0o700 })
  const file = updFile(skill.name)
  try { rmSync(file, { force: true }) } catch {}
  writeFileSync(file, JSON.stringify({ phase: 'fetch', pct: 1, version: skill.version, startedAt: Date.now() }), { mode: 0o600 })
  const child = spawn(process.execPath, [RUNNER, skill.dir, skill.updateUrl, file], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, DSH_HOME },
  })
  child.unref()
  return { toast: t(null, `开始更新 ${skill.name}`, 'Updating') }
}

/** 详情面板的完整数据（emit / patch 共用）。 */
function detailData(sessionId, loc) {
  const shaped = shapeDetail(sessionId, loc)
  return {
    name: shaped.name,
    kv: shaped.kv,
    body: shaped.body,
    toggledLabel: shaped.toggledLabel,
    desc: shaped.desc || '',
    empty: shaped.empty,
    bodyPage: shaped.bodyPage ?? 0,
    bodyPages: shaped.bodyPages ?? 1,
    bodyChars: shaped.bodyChars ?? 0,
    ...updateView(sessionId),
  }
}

function shapeDetail(sessionId, loc) {
  const s = selectedSkill(sessionId)
  if (!s) {
    return {
      name: t(loc, '技能详情', 'Skill detail'),
      empty: true,
      kv: [],
      body: t(loc, '先从技能列表里点一个技能。', 'Pick a skill from the list first.'),
      toggledLabel: t(loc, '—', '—'),
      desc: '',
    }
  }
  const full = s.ok ? s.body : `${s.error}\n\n${s.file}`
  const chars = Array.from(full)
  const pages = Math.max(1, Math.ceil(chars.length / BODY_PAGE))
  const vs = viewOf('detail', sessionId)
  let page = Number.isInteger(vs.bodyPage) ? vs.bodyPage : 0
  if (page >= pages) page = pages - 1
  if (page < 0) page = 0
  vs.bodyPage = page
  const body = pages === 1
    ? full
    : `${chars.slice(page * BODY_PAGE, (page + 1) * BODY_PAGE).join('')}\n\n———— ${t(loc, `第 ${page + 1}/${pages} 页 · 共 ${chars.length} 字`, `page ${page + 1}/${pages} · ${chars.length} chars`)} ————`
  const descFull = String(s.description || s.error || '')
  const desc = Array.from(descFull).length > DESC_MAX
    ? `${clip(descFull, DESC_MAX)}\n\n…（完整说明共 ${Array.from(descFull).length} 字，用「复制路径」打开文件看全部）`
    : descFull
  return {
    name: s.name || basename(s.dir),
    empty: false,
    enabled: s.enabled,
    locked: s.locked,
    status: !s.ok ? t(loc, '解析失败', 'Broken') : s.enabled ? t(loc, '启用中', 'Enabled') : t(loc, '已停用', 'Disabled'),
    kv: [
      [t(loc, '来源', 'Source'), t(loc, SOURCE_LABEL[s.source]?.zh || s.source, SOURCE_LABEL[s.source]?.en || s.source)],
      [t(loc, '状态', 'State'), !s.ok ? t(loc, '解析失败', 'Broken') : s.enabled ? t(loc, '启用中', 'Enabled') : t(loc, '已停用', 'Disabled')],
      [t(loc, '路径', 'Path'), clip(s.file, 90)],
      [t(loc, '大小', 'Size'), s.size ? `${Math.round(s.size / 102.4) / 10} KB` : '—'],
      ...(s.version ? [[t(loc, '版本', 'Version'), s.version]] : []),
      [t(loc, '更新源', 'Updates'), s.updateUrl ? clip(s.updateUrl, 70) : t(loc, '未配置（无 skill-release.json）', 'not configured')],
      ...(s.dup ? [[t(loc, '同名', 'Same name'), t(loc, `${s.dup} 处，靠前的目录生效`, `${s.dup} copies`)]] : []),
    ],
    body,
    bodyPages: pages,
    bodyPage: page,
    bodyChars: chars.length,
    toggledLabel: s.enabled ? t(loc, '停用', 'Disable') : t(loc, '启用', 'Enable'),
    desc,
  }
}

// ── 停用 / 启用：在所属根目录里挪进挪出 .off/ ─────────────────────────────
function toggleSkill(s) {
  if (!s) return { error: '没找到技能' }
  if (s.locked) return { error: '内置技能目录只读' }
  const rootDir = s.root
  const name = s.entry
  const from = join(rootDir, s.enabled ? name : join(OFF, name))
  const to = join(rootDir, s.enabled ? join(OFF, name) : name)
  const target = from
  if (!existsSync(target)) return { error: '文件已经不在原位' }
  if (existsSync(to)) return { error: '目标位置已有同名项' }
  try {
    if (s.enabled) mkdirSync(join(rootDir, OFF), { recursive: true })
    renameSync(target, to)
  } catch (e) {
    return { error: `挪动失败：${e?.code || e?.message || '未知'}` }
  }
  cache.data = null
  picked.set(`detail:${s.__sid ?? 'global'}`, to)
  return { ok: true }
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    // 状态条：技能总数
    ctx.dshGo.strip('count', (scope, emit, caps) => {
      let stopped = false
      const paint = () => {
        if (stopped) return
        try {
          const { skills } = scan()
          const total = skills.length
          const off = skills.filter((s) => !s.enabled).length
          const text = isEn(caps?.locale)
            ? `Skills ${total}${off ? ` · ${off} off` : ''}`
            : `技能 ${total}${off ? ` · 停用 ${off}` : ''}`
          emit({ text: clip(text, 24), icon: 'skill', tone: off ? 'warn' : undefined })
        } catch {
          emit({ text: t(caps?.locale, '技能 · 读不到', 'skills offline'), icon: 'warning', tone: 'warn' })
        }
      }
      paint()
      const timer = setInterval(paint, 60_000)
      return () => { stopped = true; clearInterval(timer) }
    })

    // 技能列表面板
    ctx.dshGo.panel('skills', {
      view: (scope, caps) => {
        const loc = caps?.locale
        const root = {
          v: 2,
          type: 'stack',
          title: t(loc, '技能管理', 'Skills manager'),
          children: [
            { type: 'row', children: [
              { type: 'metric', label: { $: 'data.totals.0.label' }, value: { $: 'data.totals.0.value' } },
              { type: 'metric', label: { $: 'data.totals.1.label' }, value: { $: 'data.totals.1.value' }, tone: 'good' },
              { type: 'metric', label: { $: 'data.totals.2.label' }, value: { $: 'data.totals.2.value' }, tone: 'warn' },
            ] },
            { type: 'options', id: 'filter', options: { $: 'data.filterOptions' }, selected: { $: 'data.filter' } },
            {
              type: 'form',
              submit: 'search',
              submitLabel: t(loc, '搜索', 'Search'),
              children: [
                { type: 'textField', label: t(loc, '关键词', 'Keyword'), bind: 'data.draftQuery', placeholder: t(loc, '名字、说明或来源', 'name, description, source') },
              ],
            },
            { type: 'list', items: { $: 'data.items' } },
            { type: 'text', tone: 'muted', text: { $: 'data.pageText' } },
            { type: 'actions', items: [
              { label: t(loc, '上一页', 'Prev'), icon: 'reply', action: 'prev' },
              { label: t(loc, '下一页', 'Next'), icon: 'more', action: 'next' },
              { label: t(loc, '检查更新', 'Update all'), icon: 'download', action: 'updateAll' },
              { label: t(loc, '全部启用', 'Enable all'), action: 'enableAll' },
            ] },
            { type: 'text', tone: 'muted', text: { $: 'data.summary' } },
            { type: 'divider' },
            { type: 'text', tone: 'muted', text: t(loc, '停用只是把技能挪进该目录的 .off/，随时可以启用回来。', 'Disabling only moves a skill into that root’s .off/.') },
            { type: 'collapsible', label: t(loc, '扫描的目录', 'Scanned roots'), expanded: false, children: [
              { type: 'text', tone: 'muted', text: { $: 'data.rootsText' } },
              { type: 'form', submit: 'addRoot', submitLabel: t(loc, '添加目录', 'Add root'), children: [
                { type: 'textField', label: t(loc, '技能目录', 'Skill dir'), bind: 'data.draftRoot', placeholder: '/root/workspace/.dsh/skills' },
              ] },
              { type: 'options', id: 'customRoot', options: { $: 'data.customOptions' }, selected: { $: 'data.customSelected' } },
              { type: 'actions', items: [
                { label: t(loc, '移除所选目录', 'Remove selected'), action: 'removeRoot' },
              ] },
            ] },
          ],
        }
        return root
      },
      data: (scope, emit, caps) => {
        const loc = caps?.locale
        let stopped = false
        const push = () => {
          if (stopped) return
          emit(listData(scope?.sessionId, loc))
        }
        push()
        const timer = setInterval(push, 30_000)
        return () => { stopped = true; clearInterval(timer) }
      },
      actions: {
        reload: (scope, event) => {
          cache.data = null
          return { patch: listData(scope?.sessionId, event?.locale), toast: t(event?.locale, '已刷新', 'Refreshed') }
        },
        filter: (scope, event) => {
          const v = event?.value?.value ?? event?.value
          const st = viewOf('skills', scope?.sessionId)
          if (typeof v === 'string' && v) st.filter = v
          st.page = 0
          return { patch: listData(scope?.sessionId, event?.locale) }
        },
        search: (scope, event) => {
          const v = event?.value ?? {}
          const bag = v.values && typeof v.values === 'object' ? v.values : v
          const raw = bag?.draftQuery ?? bag?.['draftQuery'] ?? ''
          const st = viewOf('skills', scope?.sessionId)
          st.query = String(raw || '').slice(0, 120)
          st.page = 0
          return { patch: listData(scope?.sessionId, event?.locale), toast: st.query ? t(event?.locale, `搜「${clip(st.query, 12)}」`, 'Searched') : t(event?.locale, '已清空搜索', 'Cleared') }
        },
        prev: (scope, event) => {
          const st = viewOf('skills', scope?.sessionId)
          st.page = Math.max(0, (st.page || 0) - 1)
          return { patch: listData(scope?.sessionId, event?.locale) }
        },
        next: (scope, event) => {
          const st = viewOf('skills', scope?.sessionId)
          st.page = (st.page || 0) + 1
          return { patch: listData(scope?.sessionId, event?.locale) }
        },
        clear: (scope, event) => {
          const st = viewOf('skills', scope?.sessionId)
          st.query = ''
          st.filter = 'all'
          st.page = 0
          return { patch: listData(scope?.sessionId, event?.locale), toast: t(event?.locale, '已清空', 'Cleared') }
        },
        customRoot: (scope, event) => {
          const v = event?.value?.value ?? event?.value
          const st = viewOf('skills', scope?.sessionId)
          if (typeof v === 'string' && v) st.customRoot = v
          return { patch: { customSelected: st.customRoot === undefined ? null : String(st.customRoot) } }
        },
        removeRoot: (scope, event) => {
          const st = viewOf('skills', scope?.sessionId)
          const idx = Number(st.customRoot)
          const state = readState()
          if (!Number.isInteger(idx) || !state.roots[idx]) return { toast: t(event?.locale, '先选一个自定义目录', 'Pick a root first') }
          state.roots.splice(idx, 1)
          writeState(state)
          st.customRoot = undefined
          cache.data = null
          return { patch: listData(scope?.sessionId, event?.locale), toast: t(event?.locale, '已移除', 'Removed') }
        },
        addRoot: (scope, event) => {
          const v = event?.value ?? {}
          const bag = v.values && typeof v.values === 'object' ? v.values : v
          const raw = String(bag?.draftRoot ?? '').trim()
          if (!raw) return { toast: t(event?.locale, '先填目录', 'Enter a path') }
          const abs = raw.startsWith('/') ? raw : resolve(process.cwd(), raw)
          if (!existsSync(abs)) return { toast: t(event?.locale, '这个目录不存在', 'No such directory') }
          try { if (!statSync(abs).isDirectory()) return { toast: t(event?.locale, '要填目录不是文件', 'Not a directory') } } catch { return { toast: t(event?.locale, '读不到这个目录', 'Unreadable') } }
          const st = readState()
          if (!st.roots.includes(abs)) st.roots.push(abs)
          writeState(st)
          cache.data = null
          return { patch: listData(scope?.sessionId, event?.locale), toast: t(event?.locale, '已加入扫描', 'Root added') }
        },
        updateAll: (scope, event) => {
          const loc = event?.locale
          cache.data = null
          const { skills } = scan()
          const targets = skills.filter((s) => s.ok && s.updateUrl && !s.locked)
          if (targets.length === 0) return { toast: t(loc, '没有配置更新源的技能', 'No updatable skills') }
          let started = 0
          for (const s of targets) {
            try {
              mkdirSync(UPDATE_DIR, { recursive: true, mode: 0o700 })
              const file = updFile(s.name)
              try { rmSync(file, { force: true }) } catch {}
              writeFileSync(file, JSON.stringify({ phase: 'fetch', pct: 1, version: s.version, startedAt: Date.now() }), { mode: 0o600 })
              const child = spawn(process.execPath, [RUNNER, s.dir, s.updateUrl, file], {
                detached: true, stdio: 'ignore', env: { ...process.env, DSH_HOME: DSH_HOME },
              })
              child.unref()
              started++
            } catch {}
          }
          return {
            patch: listData(scope?.sessionId, loc),
            toast: t(loc, `已在后台更新 ${started} 个技能`, `${started} updating`),
          }
        },
        enableAll: (scope, event) => {
          const { skills } = scan()
          const off = skills.filter((s) => !s.enabled && !s.locked).slice(0, 200)
          if (!off.length) return { toast: t(event?.locale, '没有停用的技能', 'Nothing disabled') }
          let ok = 0
          let fail = 0
          for (const s of off) {
            s.__sid = scope?.sessionId
            const r = toggleSkill(s)
            if (r.ok) ok++
            else fail++
          }
          cache.data = null
          return {
            patch: listData(scope?.sessionId, event?.locale),
            toast: fail
              ? t(event?.locale, `启用 ${ok}，失败 ${fail}`, `${ok} on, ${fail} failed`)
              : t(event?.locale, `已启用 ${ok} 个`, `${ok} enabled`),
          }
        },
        open: (scope, event) => {
          const k = event?.value?.k ?? event?.value
          if (typeof k === 'string' && k) {
            picked.set(`detail:${scope?.sessionId ?? 'global'}`, k)
            viewOf('detail', scope?.sessionId).bodyPage = 0
          }
          return { open: 'panel:detail' }
        },
      },
    })

    // 详情面板
    ctx.dshGo.panel('detail', {
      view: (scope, caps) => {
        const loc = caps?.locale
        return {
          v: 2,
          type: 'stack',
          title: { $: 'data.name' },
          children: [
            { type: 'keyValue', items: { $: 'data.kv' } },
            { type: 'text', text: t(loc, '技能说明', 'Description'), style: { size: 'caption', weight: 'bold' } },
            { type: 'callout', text: { $: 'data.desc' }, tone: 'info' },
            { type: 'divider' },
            { type: 'text', text: t(loc, '技能文件全文', 'Full skill file'), style: { size: 'caption', weight: 'bold' } },
            { type: 'actions', items: [
              { label: { $: 'data.toggledLabel' }, action: 'toggle' },
              { label: t(loc, '检查更新', 'Update'), icon: 'download', action: 'checkUpdate' },
              { label: t(loc, '复制路径', 'Copy path'), icon: 'copy', action: 'copyPath' },
              { label: t(loc, '去对话', 'Use it'), icon: 'chat', action: 'use' },
            ] },
            { type: 'progress', value: { $: 'data.updPct' }, max: 100, label: { $: 'data.updLabel' }, caption: { $: 'data.updNote' }, tone: { $: 'data.updTone' } },
            { type: 'text', text: { $: 'data.body' }, style: { size: 'body' } },
            { type: 'text', tone: 'muted', text: t(loc, '正文按页显示，整份文件用「复制路径」拿位置后直接打开。', 'Body is paged; copy the path to open the whole file.') },
            { type: 'actions', items: [
              { label: t(loc, '上一页', 'Prev'), icon: 'reply', action: 'bodyPrev' },
              { label: t(loc, '下一页', 'Next'), icon: 'more', action: 'bodyNext' },
              { label: t(loc, '复制本页', 'Copy page'), icon: 'copy', action: 'copyFull' },
              { label: t(loc, '返回列表', 'Back'), icon: 'reply', action: 'back' },
            ] },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const loc = caps?.locale
        let stopped = false
        const push = () => {
          if (stopped) return
          emit(detailData(scope?.sessionId, loc))
        }
        push()
        const timer = setInterval(() => {
          const s = selectedSkill(scope?.sessionId)
          const st = s?.version ? readUpd(s.name) : null
          if (st && !st.done) push()
        }, 1200)
        return () => { stopped = true; clearInterval(timer) }
      },
      actions: {
        toggle: (scope, event) => {
          const s = selectedSkill(scope?.sessionId)
          if (!s) return { toast: t(event?.locale, '没找到技能', 'Not found') }
          s.__sid = scope?.sessionId ?? 'global'
          const wasOn = s.enabled
          const r = toggleSkill(s)
          if (r.error) return { toast: clip(r.error, 40) }
          cache.data = null
          return {
            patch: detailData(scope?.sessionId, event?.locale),
            toast: wasOn ? t(event?.locale, '已停用', 'Disabled') : t(event?.locale, '已启用', 'Enabled'),
          }
        },
        checkUpdate: (scope, event) => {
          const s = selectedSkill(scope?.sessionId)
          if (!s) return { toast: t(event?.locale, '没找到技能', 'Not found') }
          if (!s.updateUrl) return { toast: t(event?.locale, '这个技能没有更新源', 'No update source') }
          if (s.locked) return { toast: t(event?.locale, '内置技能只读', 'Bundled skill is read-only') }
          startUpdate(s, scope?.sessionId)
          return { patch: detailData(scope?.sessionId, event?.locale), toast: t(event?.locale, '开始检查更新', 'Checking') }
        },
        copyPath: (scope, event) => {
          const s = selectedSkill(scope?.sessionId)
          if (!s) return { toast: t(event?.locale, '没找到技能', 'Not found') }
          return { copy: s.file, toast: t(event?.locale, '路径已复制', 'Path copied') }
        },
        copyFull: (scope, event) => {
          const s = selectedSkill(scope?.sessionId)
          if (!s) return { toast: t(event?.locale, '没找到技能', 'Not found') }
          const shaped = shapeDetail(scope?.sessionId, event?.locale)
          const text = `${s.name}\n${shaped.body}`
          return {
            copy: text.slice(0, 7900),
            toast: t(event?.locale, `已复制第 ${(shaped.bodyPage ?? 0) + 1}/${shaped.bodyPages ?? 1} 页`, 'Page copied'),
          }
        },
        use: (scope, event) => {
          const s = selectedSkill(scope?.sessionId)
          if (!s || !s.ok) return { toast: t(event?.locale, '这个技能解析失败', 'Broken skill') }
          return { insert: `用 ${s.name} 技能：` }
        },
        bodyPrev: (scope, event) => {
          const st = viewOf('detail', scope?.sessionId)
          st.bodyPage = Math.max(0, (st.bodyPage || 0) - 1)
          return { patch: detailData(scope?.sessionId, event?.locale) }
        },
        bodyNext: (scope, event) => {
          const st = viewOf('detail', scope?.sessionId)
          st.bodyPage = (st.bodyPage || 0) + 1
          return { patch: detailData(scope?.sessionId, event?.locale) }
        },
        back: () => ({ open: 'panel:skills' }),
      },
    })
  })
}
