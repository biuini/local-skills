# local-skills · 技能管理

dsh-go 手机 App 原生插件：一屏看清本机所有技能，支持搜索、看正文、停用 / 启用、从远端一键更新。

## 入口

- 输入框上方胶囊「技能管理」→ 打开技能面板
- 输入框上方状态条「技能 N · 停用 M」→ 点开同一个面板
- 加号面板「技能」→ 同上
- 面板在：全部功能、对话详情页「插件」页签、聊天页「插件」胶囊

## 面板能干什么

| 区域 | 作用 |
|---|---|
| 三个数字 | 技能总数 / 启用 / 停用 |
| 筛选按钮 | 全部、启用、停用、重复、解析失败 |
| 搜索框 | 按名字、说明、来源过滤（回车提交） |
| 技能列表 | 点一行进详情；右侧显示版本和来源，重复的技能显示「重复 N」 |
| 上一页 / 下一页 | 每页 25 条 |
| 检查更新 | 给所有配了更新源的技能排后台更新 |
| 全部启用 | 把该主机上所有停用技能一次启用回来 |
| 扫描的目录 | 折叠区：列出正在扫描的目录，可加目录、可移除自定义目录 |

详情页：来源、状态、路径、大小、版本、更新源、同名副本数；技能说明（frontmatter 的
`description`，最多 1200 字）；技能文件全文按 2200 字/页分页显示，可上一页 / 下一页 /
复制本页；以及停用 / 启用、检查更新、复制路径、去对话（往输入框塞一句 `用 xxx 技能：`，不会自动发送）。

## 在线更新

技能目录里带 `skill-release.json` 就会显示「版本」和「更新源」，可以联网更新：

```json
{
  "skillId": "archify",
  "version": "3.2.0",
  "updateManifestUrl": "https://example.com/skill-updates/archify/stable.json",
  "source": { "repository": "https://github.com/owner/repo" }
}
```

远端清单里要有 `version`；下载地址取 `artifact.url`，没有就按 `source.repository` +
`source.ref` 拼 GitHub tag 归档（直接走 codeload，避开 Node fetch 跟不上的 302）。

流程：读本地版本 → 拉清单比对 → 新版才下载 → 重试 3 次 + 字节数校验 → 解压 →
校验包内版本号必须等于清单版本 → 备份旧目录后覆盖。

**下载在独立进程里跑**（`lib/update-runner.mjs`），所以不受桥接层 60 秒待处理任务上限
限制；进度写进 `$DSH_HOME/dsh-go/plugin-data/local-skills/updates/<技能名>.json`，
详情页每 1.2 秒轮询一次显示进度条。

- 覆盖前旧目录整份改名备份为 `.技能名.bak-时间戳`，写失败自动回滚
- 更新永远写回原位，`.off/` 里停用过的技能更新后仍然停用
- 内置技能目录（只读）不会更新
- 清单里的 `artifact.sha256` 只作提示：GitHub 自动打的 tag 归档不是字节稳定的，真正的把关是包内版本号

## 停用怎么实现

停用 = 把技能目录（或单文件 `xxx.md`）挪进它所在技能根目录下的 `.off/`。
DSH 的技能发现只看根目录第一层，`.off/` 里的不会被扫到，所以立刻生效；
启用就是移回来。全过程可逆，不删任何文件，不动技能正文。

- `~/.dsh/skills`、`~/.agents/skills`、项目 `.dsh/skills` / `.agents/skills` 都支持
- 内置技能目录（`DSH_BUNDLED_SKILL_DIR`）标为只读，不会挪动
- 目标位置已有同名项时会拒绝，不覆盖

## 扫描的目录与顺序

按 DSH 官方优先级：项目 `.dsh/skills` → 项目 `.agents/skills` → 自定义目录 → `~/.dsh/skills`
→ `~/.agents/skills` → 内置目录。同一真实目录被多个来源命中时只算一次（避免重复计数）。

自定义目录存在 `$DSH_HOME/dsh-go/plugin-data/local-skills/state.json`，引擎重置时保留。

## 数据

- 技能列表缓存 8 秒，状态条 60 秒刷新一次（只数条目，不读正文），面板 30 秒刷新一次
- 列表的筛选 / 搜索 / 翻页 / 启停都在本地即时计算，直接 patch 回视图，不等刷新
- 只有「检查更新」会联网，且只访问技能自己 `skill-release.json` 里声明的更新源
- 不读技能正文以外的任何文件，不修改技能正文

## 安装 / 卸载

```sh
dsh plugin --profile web add    /root/.dsh/dsh-go/plugins/local-skills
dsh plugin --profile web remove local-skills
```

改 `lib/` 里的代码后要在 App「引擎」页重启引擎；只改 `package.json` 清单会自动重读。


## 目录结构

```
local-skills/
├── package.json          # dshGo 清单：胶囊、状态条、加号工具、两个面板
├── cordis.patch.yml      # 引擎侧挂载点
├── lib/
│   ├── index.js          # 插件主体：扫描、视图、动作
│   └── update-runner.mjs # 更新执行器，spawn 成独立进程
└── README.md
```

## License

MIT
