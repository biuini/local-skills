// 技能更新执行器：由插件 spawn 成独立进程跑，避免 60 秒 pending 上限。
// 用法: node update-runner.mjs <skillDir> <manifestUrl> <stateFile>
// 状态写入 stateFile，插件轮询它显示进度。
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync,
  writeFileSync, readdirSync, cpSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'

const [skillDir, manifestUrl, stateFile] = process.argv.slice(2)
const startedAt = Date.now()

function writeState(patch) {
  try {
    mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 })
    let cur = {}
    try { cur = JSON.parse(readFileSync(stateFile, 'utf8')) || {} } catch {}
    writeFileSync(stateFile, JSON.stringify({ ...cur, ...patch, at: Date.now() }, null, 2), { mode: 0o600 })
  } catch {}
}

function fail(message) {
  writeState({ phase: 'error', error: String(message).slice(0, 300), done: true })
  process.exit(1)
}

function readRelease(dir) {
  try { return JSON.parse(readFileSync(join(dir, 'skill-release.json'), 'utf8')) } catch { return null }
}

function cmpVersion(a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.\-+]/).map((x) => parseInt(x, 10) || 0)
  const pb = String(b).replace(/^v/, '').split(/[.\-+]/).map((x) => parseInt(x, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d > 0 ? 1 : -1
  }
  return 0
}

/** 从 release 记录拼出下载地址：优先 artifact.url，其次 GitHub tag 归档。 */
function archiveUrl(manifest, release) {
  const direct = manifest?.artifact?.url || manifest?.downloadUrl
  if (typeof direct === 'string' && direct.startsWith('https://')) return direct
  const repo = manifest?.source?.repository || release?.source?.repository
  const ref = manifest?.source?.ref || manifest?.version
  if (typeof repo === 'string' && repo.startsWith('https://') && ref) {
    const m = /^https:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(repo)
    // GitHub 的 /archive/ 会 302 到 codeload；Node fetch 跟这个跳转会失败，直连 codeload
    if (m) return `https://codeload.github.com/${m[1]}/${m[2]}/tar.gz/refs/tags/${encodeURIComponent(ref)}`
    const base = repo.replace(/\.git$/, '').replace(/\/$/, '')
    return `${base}/archive/refs/tags/${encodeURIComponent(ref)}.tar.gz`
  }
  return null
}

async function main() {
  if (!skillDir || !manifestUrl) fail('缺少参数')
  const release = readRelease(skillDir)
  if (!release?.skillId) fail('这个技能没有 skill-release.json，无法判断更新源')

  writeState({ skill: release.skillId, dir: skillDir, phase: 'fetch', pct: 3, version: release.version, error: null, done: false, startedAt })

  // 1) 拉远端清单
  let manifest
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 20000)
    const res = await fetch(manifestUrl, { signal: ctrl.signal, headers: { Accept: 'application/json' } })
    clearTimeout(timer)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    manifest = await res.json()
  } catch (e) {
    fail(`读取更新清单失败：${e?.message || e}`)
  }
  if (!manifest?.version) fail('更新清单里没有版本号')

  if (cmpVersion(manifest.version, release.version) <= 0) {
    writeState({ phase: 'uptodate', pct: 100, latest: manifest.version, done: true, error: null })
    process.exit(0)
  }

  const url = archiveUrl(manifest, release)
  if (!url) fail('更新清单里没有可用的下载地址')

  writeState({ phase: 'download', pct: 5, latest: manifest.version, url, done: false })

  // 2) 流式下载到临时文件（带重试；总量不符视为失败重下）
  const work = join(tmpdir(), `dsh-skill-upd-${Date.now()}`)
  mkdirSync(work, { recursive: true })
  const tgz = join(work, 'pkg.tar.gz')
  let digest = ''
  let gotBytes = 0
  let wantBytes = 0
  let shaMatch = false

  const once = async () => {
    let bytes = 0
    let total = 0
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 300000)
    try {
      const res = await fetch(url, { signal: ctrl.signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      total = Number(res.headers.get('content-length')) || 0
      const hash = createHash('sha256')
      const out = createWriteStream(tgz)
      const reader = res.body.getReader()
      let last = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value.length
        hash.update(value)
        if (!out.write(value)) await new Promise((r) => out.once('drain', r))
        const now = Date.now()
        if (now - last > 500) {
          last = now
          const pct = total ? Math.min(70, 5 + Math.round((bytes / total) * 65)) : Math.min(70, 5 + Math.round(bytes / 1048576))
          writeState({ phase: 'download', pct, received: bytes, total })
        }
      }
      await new Promise((r) => out.end(r))
      digest = hash.digest('hex')
      gotBytes = bytes
      wantBytes = total
      if (total > 0 && bytes !== total) throw new Error(`下载不完整：${bytes}/${total} 字节`)
      return true
    } finally {
      clearTimeout(timer)
    }
  }

  let downloaded = false
  let lastErr = null
  for (let i = 0; i < 3 && !downloaded; i++) {
    try { downloaded = await once() } catch (e) {
      lastErr = e
      try { rmSync(tgz, { force: true }) } catch {}
      if (i < 2) writeState({ phase: 'download', pct: 5, retry: i + 1, error: `重试 ${i + 1}/3：${e?.message || e}` })
    }
  }
  if (!downloaded) {
    rmSync(work, { recursive: true, force: true })
    fail(`下载失败：${lastErr?.message || lastErr}`)
  }

  const wantSha = manifest?.artifact?.sha256
  shaMatch = !wantSha || wantSha.toLowerCase() === digest
  // GitHub 自动打的 tag 归档不是字节稳定的，sha 对不上只作提示，最后再用版本号把关
  writeState({ phase: 'unpack', pct: 72, received: gotBytes, total: wantBytes, sha256: digest, shaMatch })

  // 3) 解压
  const extractDir = join(work, 'x')
  mkdirSync(extractDir, { recursive: true })
  try {
    execFileSync('tar', ['-xzf', tgz, '-C', extractDir], { timeout: 180000, stdio: 'pipe' })
  } catch (e) {
    rmSync(work, { recursive: true, force: true })
    fail(`解压失败：${e?.message || e}`)
  }

  writeState({ phase: 'apply', pct: 85 })

  // 4) 找到含 SKILL.md 的根目录
  let srcRoot = null
  const walk = (dir, depth) => {
    if (depth > 3 || srcRoot) return
    if (existsSync(join(dir, 'SKILL.md'))) { srcRoot = dir; return }
    let ents = []
    try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of ents) if (e.isDirectory()) walk(join(dir, e.name), depth + 1)
  }
  walk(extractDir, 0)
  if (!srcRoot) {
    rmSync(work, { recursive: true, force: true })
    fail('下载包里找不到 SKILL.md')
  }

  // 4.5) 版本把关：解出来的技能版本必须等于清单版本
  const got = readRelease(srcRoot)
  if (got?.version && cmpVersion(got.version, manifest.version) !== 0) {
    rmSync(work, { recursive: true, force: true })
    fail(`下载内容版本不符：清单 ${manifest.version}，实际 ${got.version}`)
  }

  // 5) 备份旧目录 → 覆盖文件（更新永远写回原位，.off 状态不丢）
  const parent = dirname(skillDir)
  const name = basename(skillDir)
  const backup = join(parent, `.${name}.bak-${Date.now()}`)
  try {
    if (existsSync(skillDir)) renameSync(skillDir, backup)
    mkdirSync(skillDir, { recursive: true, mode: 0o700 })
    cpSync(srcRoot, skillDir, { recursive: true, force: true, dereference: false })
    const next = { ...(readRelease(backup) || {}), ...manifest, skillId: release.skillId, version: manifest.version }
    writeFileSync(join(skillDir, 'skill-release.json'), JSON.stringify(next, null, 2), { mode: 0o600 })
  } catch (e) {
    try {
      if (existsSync(skillDir)) rmSync(skillDir, { recursive: true, force: true })
      if (existsSync(backup)) renameSync(backup, skillDir)
      writeState({ phase: 'error', error: `写入失败，已回滚：${e?.message || e}`, done: true, rolledBack: true })
    } catch (e2) {
      writeState({ phase: 'error', error: `写入失败且回滚失败：${e?.message || e}`, done: true, rolledBack: false })
    }
    rmSync(work, { recursive: true, force: true })
    process.exit(1)
  }

  rmSync(work, { recursive: true, force: true })
  writeState({
    phase: 'done', pct: 100, done: true, error: null,
    from: release.version, to: manifest.version,
    backup, seconds: Math.round((Date.now() - startedAt) / 1000), shaMatch,
    summary: String(manifest.summary || '').slice(0, 400),
  })
  process.exit(0)
}

main().catch((e) => fail(e?.message || String(e)))
