# code-metrics-action

代码度量扫描插件，检测代码规模、平均函数代码行数、平均圈复杂度、代码重复率和文件重复率，帮助团队量化代码质量与重复度。

## 功能

| 指标             | 说明                               | 支持语言             |
| ---------------- | ---------------------------------- | -------------------- |
| 代码规模         | 有效代码行数                       | 200+ 种（scc 驱动）  |
| 平均函数代码行数 | 函数体有效代码行的算术平均值       | 26 种（lizard 驱动） |
| 平均圈复杂度     | 函数级圈复杂度的算术平均值         | 同上（lizard 驱动）  |
| 代码重复率       | 重复代码行占有效代码行的百分比     | 语言无关             |
| 文件重复率       | 内容完全一致文件占总文件数的百分比 | 语言无关             |

> 💡 **语言支持交集说明**：插件的 5 项指标由不同能力驱动——代码规模走 `scc`（200+ 语言），平均函数代码行数 / 平均圈复杂度走 `lizard`，两项重复率走内置文本比对（语言无关）。因此**能完整产出全部 5 项指标的语言**即 `scc 与 lizard` 的支持交集。`lizard` 未覆盖的语言仍可统计代码规模与两项重复率，但无法产出函数级指标。

`lizard` 支持（可完整扫描 5 项指标）的 26 种语言：

```text
C/C++  C#  Java  JavaScript/JSX  TypeScript/TSX  Python  Ruby  PHP  Go  Rust
Kotlin  Scala  Swift  Objective-C  Lua  Perl  R  PL/SQL  Vue.js  Erlang
Fortran  GDScript  Solidity  Structured Text  TTCN-3  Zig
```

> 上述 26 种语言是缺省扩展名白名单（50+，见「扫描范围」）中能完整产出 5 项指标的子集；白名单中的其他语言（Shell、JSON/XML/YAML 等）仅统计代码规模与重复率。

## 指标说明

- **有效代码行**：非空非注释代码行。C/C++ 预处理指令（`#include`/`#define` 等）计入代码行。
- **函数体有效代码行**：不包含函数名和函数参数在内的有效代码行。
- **重复代码**：非空非注释源代码行连续 10 行相同的代码片段即为重复代码（import 行也计入）。
- **代码重复率**：重复代码行占有效代码行的百分比。
- **文件级代码重复率**：将该文件的代码与代码仓中所有文件的代码进行比对，重复代码行数占该文件有效代码行数的百分比。
- **总文件重复率**：内容完全一致的文件数 ÷ 仓库总文件数 × 100%。若文件 A 与文件 B 内容完全一致，则 A 和 B 均计入分子（共 2 个文件），源文件本身也计入比率。

### 重复代码计数规则

- **多文件相同重复块**：若 3 个文件都包含相同的 10 行重复代码，则总代码重复行数 +30（每个文件的 10 行均计入）。
- **同文件多段重复取并集**：若 A 文件第 1-10 行与 B 文件重复，第 2-11 行与 C 文件重复，则 A 文件的重复代码行数取两段重复区间的并集，即第 1-11 行共 11 行；此时总代码重复行数为 31（A 的 11 行 + B 的 10 行 + C 的 10 行）。

## GitHub Actions 接入（OIDC 免密）

插件支持在 GitHub Actions 中运行，采用 **OIDC 免密认证**：插件向 GitHub Actions 申请 OIDC ID Token，再换取华为云临时凭证，仓库中无需配置任何长期密钥。

引用方式：

```yaml
name: code-metrics-scan

on:
  # 三种触发方式可按需选择（可组合启用），示例默认只保留手动触发：
  # 1) workflow_dispatch：手动触发，在 Actions 页面按需执行
  workflow_dispatch:
  # 2) push：代码推送触发，推送到指定分支时自动执行（按需启用，示例已注释）
  # push:
  #   branches:
  #     - master
  # 3) schedule：定时触发，按 cron 表达式定期执行（按需启用，示例已注释；GitHub 使用标准 5 段 cron）
  # schedule:
  #   - cron: "0 0 * * *"

# OIDC 免密认证：必须声明 id-token: write，插件据此向平台申请 ID Token 换取华为云临时凭证
permissions:
  contents: read
  id-token: write

jobs:
  code-metrics-scan:
    name: 代码度量检测
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v4

      - name: code-metrics-scan
        uses: openlibing/code-metrics-action@v1.0.7
        with:
          # 可选：排除指定目录/文件，不传 exclude-dirs 时除内置排除目录外默认全量扫描
          # exclude-dirs: "node_modules,target,dist,.git,.github,.mvn"
          # 可选：指定扫描的文件扩展名（覆盖式：只扫指定扩展名 + 文件名特例，如 CMakeLists.txt / Makefile 始终放行）
          # allowed-extensions: ".c,.cpp,.h"
```

## GitCode Actions 接入（OIDC 免密）

```yaml
name: code-metrics-scan

on:
  # 三种触发方式可按需选择（可组合启用），示例默认只保留手动触发：
  # 1) workflow_dispatch：手动触发，在流水线页面按需执行
  workflow_dispatch:
  # 2) push：代码推送触发，推送到指定分支时自动执行（按需启用，示例已注释）
  # push:
  #   branches:
  #     - master
  # 3) schedule：定时触发，按 cron 表达式定期执行（按需启用，示例已注释）
  # schedule:
  #   - cron: "0 0 0 * * ?"

permissions:
  repository: read
  id-token: write

jobs:
  code-metrics-scan:
    name: 代码度量指标扫描
    # 这里使用的是官方默认执行机，请按需切换为自定义执行机（如 ["self-hosted", "region=cn"]）
    runs-on: ["codearts-hosted", "ubuntu-latest", "x64", "slim"]
    steps:
      - name: Checkout
        uses: checkout

      - name: code-metrics-scan
        uses: openlibing/code-metrics-action@v1.0.7
        with:
          # 可选：排除指定目录/文件，不传 exclude-dirs 时除内置排除目录外默认全量扫描
          # exclude-dirs: "node_modules,target,dist,.git,.gitcode,.mvn,.trae,vendor"
          # 可选：指定扫描的文件扩展名（覆盖式：只扫指定扩展名 + 文件名特例，
          # 如 CMakeLists.txt / Makefile 等构建文件始终放行）；
          # 不传时按内置"常见代码扩展名白名单 + 文件名特例"扫描
          # allowed-extensions: ".c,.cpp,.h"
```

## 统一 CI 仓多仓批量模式（v1.0.7+）

除单仓模式（在目标仓自身配置 workflow）外，v1.0.7 起支持**统一 CI 仓**：在一个 CI 仓配置一条流水线，通过 `strategy.matrix` 并发扫描多个目标仓并准确上报——每个 job 的上报数据归因到该 job 扫描的**目标仓**，而非 CI 仓。

三个新增输入全部可选，缺省时单仓自扫行为保持不变；多仓场景优先从扫描根 git 元数据推断归因：

| 输入         | 作用                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repository` | 目标仓标识（完整 `.git` URL 或 `owner/name` 短写，其他形态即报错）。非空时作为上报 gitUrl（短写按扫描根 remote 的 host 拼完整 URL）；缺省从扫描根 git remote 推断                                                                                                                                                                                                                                                                                               |
| `ref`        | 目标仓引用（分支 / tag / commitId 三形态，ref 值先解析为**所属分支**再作为上报 branchName）。非空时以此值为解析输入：分支名原样上报，tag / commitId 按「分支顶端命中 → 默认分支 → 字典序首个」解析到所属分支（解析不到回落默认分支并告警，`[branch]` 日志给出依据与候选）；缺省推断链：分支名 → tag 名 → 短 sha → 平台分支兜底（tag / 短 sha 命中后同样解析到所属分支；短 sha 仅多仓/目标仓模式启用，单仓自扫 detached HEAD 无精确 tag 时保持平台目标分支兜底） |
| `path`       | 扫描根目录。缺省 `'./'`（与 checkout `path` 缺省落工作区根对齐；`'./'` 与 `'.'` 视同未提供）；目录不存在或解析到工作区外即报错，不静默扫描错误目录                                                                                                                                                                                                                                                                                                              |

**关键约定**：标准多仓模板 `path` 可缺省不写；显式使用子目录布局时（同 job 多仓、或私有插件仓本地引用），`path` 须与 checkout 的 `path` 一致并传给插件。标准形态（checkout 落工作区根）插件输入可全缺省走推断。**多仓/目标仓模式判定**（决定短 sha 归因是否启用）= `repository` 显式提供，或扫描根 git remote 可解析为完整 URL 且与流水线所在仓不同；仅 `path` 显式不算，remote 不可解析或平台仓标识非 `owner/repo` 形态时保守按单仓处理。双平台接入形态（GitCode 用静态 include；GitHub 提供静态 include 与动态矩阵两种选择，按仓数量与变更频率取用）：

- **GitCode：静态 `matrix.include` 人工维护**：

  ```yaml
  name: multi-repo-metrics-scan

  on:
    workflow_dispatch:

  permissions:
    repository: read # 仅本流水线所在仓的读权限
    id-token: write # OIDC 免密认证必需

  jobs:
    metrics-scan:
      runs-on: ["codearts-hosted", "ubuntu-latest", "x64", "slim"]
      strategy:
        fail-fast: false # 单仓失败不中断其余仓
        matrix:
          include: # 扫描范围在此直接维护；repository = 完整 .git URL；ref 必填（分支/tag/commitId 均可，tag/commitId 会解析到所属分支再上报）；path 缺省不写（checkout 落 ./）
            - repository: https://gitcode.com/openlibing/openlibing-cicd.git
              ref: master
      steps:
        - name: checkout-target # repository 传完整 .git URL
          uses: checkout
          with:
            repository: ${{ matrix.repository }}
            ref: ${{ matrix.ref }}
        - name: code-metrics-scan
          uses: openlibing/code-metrics-action@v1.0.7
          # 插件输入全缺省：gitUrl / branchName / commitId 从扫描根 git 元数据推断即目标仓
  ```

  说明：GitCode 不支持 `fromJSON` 动态矩阵，job/step name 禁止表达式，网页 job 名会拼接矩阵值。

- **GitHub：方式一——静态 `matrix.include` 人工维护**（与 GitCode 形态一致，仓数少或变更不频繁时首选）：

  ```yaml
  name: multi-repo-metrics-scan

  on:
    workflow_dispatch:

  permissions:
    contents: read
    id-token: write # OIDC 免密认证必需

  jobs:
    metrics-scan:
      runs-on: ubuntu-latest
      strategy:
        fail-fast: false # 单仓失败不中断其余仓
        matrix:
          include: # 扫描范围在此直接维护；repository = owner/name 短写；ref 必填（分支/tag/commitId 均可，tag/commitId 会解析到所属分支再上报）；path 缺省不写（checkout 落 ./）
            - repository: openlibing/openlibing-cicd
              ref: master
      steps:
        - name: checkout-target # actions/checkout 的 repository 只接受 owner/name 短写
          uses: actions/checkout@v4
          with:
            repository: ${{ matrix.repository }}
            ref: ${{ matrix.ref }}
        - name: code-metrics-scan
          uses: openlibing/code-metrics-action@v1.0.7
          # 插件输入全缺省：gitUrl / branchName / commitId 从扫描根 git 元数据推断即目标仓
  ```

  说明：与 GitCode 版的唯一差异是 `repository` 填 `owner/name` 短写，`path` 同样缺省不写（落工作区根 `./`）。

- **GitHub：方式二——`repos.json` + 前置 job + `fromJSON` 动态矩阵**（改扫描范围只动 JSON 文件，适合仓多、需集中管理）：

  ```yaml
  name: multi-repo-metrics-scan

  on:
    workflow_dispatch:

  permissions:
    contents: read
    id-token: write # OIDC 免密认证必需

  jobs:
    setup:
      runs-on: ubuntu-latest
      outputs:
        matrix: ${{ steps.parse.outputs.matrix }}
      steps:
        - uses: actions/checkout@v4 # 检出 CI 仓，读 scan-config/repos.json
        - name: parse-repos
          id: parse
          run: |
            MATRIX=$(node -e "const cfg=require('./scan-config/repos.json'); const re=/^[\w.-]+\/[\w.-]+$/, br=/^(?!\/)(?!.*\/$)(?!\.{1,2}$)[\w.\/-]+$/; if(!Array.isArray(cfg.repos)||cfg.repos.length===0) throw new Error('repos.json is empty'); if(cfg.repos.length>256) throw new Error('repos.json exceeds GitHub matrix limit (256)'); cfg.repos.forEach(r=>{if(!r||typeof r.repository!=='string'||!re.test(r.repository)||typeof r.ref!=='string'||!r.ref.trim()||!br.test(r.ref)) throw new Error('invalid repository/ref: '+JSON.stringify(r))}); process.stdout.write(JSON.stringify(cfg.repos.map(r=>({repo_name:r.repository.split('/').pop(), repository:r.repository, ref:r.ref}))))")
            echo "matrix=$MATRIX" >> "$GITHUB_OUTPUT"
    metrics-scan:
      needs: setup
      runs-on: ubuntu-latest
      name: scan-${{ matrix.repo_name }} # GitHub 支持 name 表达式（GitCode 禁止），job可只展示仓名
      strategy:
        fail-fast: false
        matrix:
          include: ${{ fromJSON(needs.setup.outputs.matrix) }}
      steps:
        - name: checkout-target # repos.json 直存 owner/name 短写，setup 仅派生 repo_name 展示名
          uses: actions/checkout@v4
          with:
            repository: ${{ matrix.repository }}
            ref: ${{ matrix.ref }}
            # path 不写 → 落工作区根 ./（每个 job 独立 runner，job 级隔离）
        - name: code-metrics-scan
          uses: openlibing/code-metrics-action@v1.0.7
          # 插件输入全缺省：gitUrl / branchName / commitId 从扫描根 git 元数据推断即目标仓（与 GitCode 版一致）
  ```

  配套 `scan-config/repos.json`（`repository` 存 `owner/name` 短写，`ref` 支持分支 / tag / commitId）：

  ```json
  {
    "repos": [
      {
        "repository": "openlibing/openlibing-cicd",
        "ref": "master"
      }
    ]
  }
  ```

  说明：`repos.json` 条目直接使用 `repository` / `ref`（与 `actions/checkout` 的 `with` 键同名，可逐字段透传），`repository` 填 `owner/name` 短写，setup 仅派生 `repo_name` 展示名。setup 输出的是**条目数组**，scan job 用 `matrix.include: ${{ fromJSON(...) }}` 直接消费——数组不能整体赋给 `matrix`（`matrix` 必须是映射）。

**分支归因**：服务端按**分支**注册扫描记录，因此插件上报的 `branchName` 始终是分支名，不是 tag / commitId：

1. `ref` 为分支名（本地或远程跟踪分支存在，`origin/x` 自动归一为 `x`）→ 原样上报，**零网络开销**（本地 3–4 次轻量 git 查询：列远程、多远程时读当前分支 upstream 选远程、列分支引用、取分支顶端提交用于同源自检；唯一远程时跳过 upstream 查询，多远程且本地无同名分支时按远程数每次多 1 次查询）；
2. `ref` 为 tag 或 commitId → 先取该提交（`git rev-parse <ref>^{commit}`），再用 `git for-each-ref --contains` 找出包含它的分支，规则为「**分支顶端命中 → 默认分支 → 字典序首个**」（分支 HEAD 正好是该提交优先，其次默认分支，再按名称字典序取首个）；候选分支列表打印在 `[branch]` 日志中，便于复核取了哪个分支；候选集可能不完整（浅克隆补历史失败 / 远端不可达）时，`[branch]` 用 warning 级别提示需人工复核；非降级情况下（顶端命中 / 默认分支 / 字典序）均以 info 级别打印所选分支与候选列表；
   - 注意：`checkout` 检出 tag / 单个 commitId 时通常是**浅克隆**（`git fetch --depth 1 <tag>`/`<sha>`），此时仓内只看得到该 ref，查不到任何分支引用。插件仅在「浅克隆且候选为空或没有顶端命中」时执行一次
     `git fetch --unshallow --no-tags --no-write-fetch-head <remote> '+refs/heads/*:refs/remotes/<remote>/*'` 补全历史后重查——显式给出 heads refspec 是必需的，否则单 ref 浅克隆的 `remote.origin.fetch` 只含 tag，补完仍没有分支引用（`--no-write-fetch-head` 需 git ≥ 2.29，老版本触发「unknown option」时自动去掉该选项重试一次）；`<remote>` 依次取唯一远程、当前分支的 upstream 远程、`origin`、第一个远程（远程名可含 `/`，按最长前缀匹配），兼容扫描根不是标准 `origin` 克隆的情形；远程名需匹配 `[A-Za-z0-9][A-Za-z0-9._/-]*`（长度 ≤128），不满足的远程被忽略并打印 `[branch] 忽略非法远程名` 告警；
3. 解析不到所属分支（远端不可达、补历史失败等）→ 回落默认分支并告警；默认分支按「本地 `<remote>/HEAD` → `git ls-remote --symref <remote> HEAD` → 本地 `master` / `main` 探测 → `git ls-remote --heads <remote>`」依次确定；默认分支也取不到 → 保留原值上报并告警（`[branch]` 日志给出原因），扫描结果仍正常输出。

**归因自检**：解析出的提交（分支形态取其顶端提交）与扫描根 `HEAD` 不一致时，`[branch]` 会告警提示「检出内容与声明 ref 不同源」，`commitId` 始终以扫描根为准。

> 无需为 tag / commit 维度的归档在平台手工建立分支视图；同一次 tag 构建会归入其所属分支的扫描记录。

**开销与约束**：

- 只有 tag / commitId 且浅克隆时才可能走网络：最坏一次 `fetch --unshallow` + 一两次 `ls-remote`；非浅克隆但本地缺少 `<remote>/HEAD` 引用时，确定默认分支仍需最多两次 `ls-remote`。网络调用带 60s 超时并关闭交互式凭证提示（`GIT_TERMINAL_PROMPT=0`），失败即降级并在 `[branch]` 日志标注「候选集可能不完整」；能命中分支名或已有 `<remote>/HEAD` / 本地 `master`、`main` 时解析完全本地完成，无网络开销。
- 补历史用到的 `--no-write-fetch-head` 需 git ≥ 2.29，老版本自动重试一次不带该选项；其余命令均为长期稳定选项。
- 大仓补全历史会下载全部分支历史。若流水线对时长敏感，可在 `checkout` 后自行保证 remote 已 fetch 分支（如设 `fetch-depth: 0`），插件检测到非浅克隆就会跳过 fetch。
- `ref` 必须是合法的 git 引用名（`git check-ref-format` 口径：不含控制字符/空白（含 C1 控制符）、全部 Unicode 格式字符（`\p{Cf}`：零宽、双向覆写、ALM、标签字符 U+E0000–E007F 等）、变体选择符（U+FE00–FE0F、U+E0100–E01EF）与 Hangul 填充字符（U+115F/1160/3164/FFA0），不含 `~ ^ : ? * [ \`，不含 `..` / `@{` / 单 `@`，不以 `-` 或 `/` 开头、不以 `/` 或 `.` 结尾、不含 `//` 与空路径段、不以 `.` 开头或 `.lock` 结尾，且**每个 `/` 分段**的 UTF-8 字节数 ≤255——git 对 refname 总长无限制，255 是文件系统单段文件名上限，故多段长 ref 合法）；CJK 等可见的非 ASCII 字符是合法 ref（如 `v1.0.0-发布`），予以放行。非法值不会进入 git 参数；有平台分支时按平台分支上报，平台分支不可得时上报剥离内嵌凭证与控制字符后的原值，两种情况都告警。
- 日志/输出行中的 git 错误信息会先剔除 URL 内嵌凭证（`scheme://user:pass@host`、无 scheme 的 `user:pass@host`）再输出。端口判定只在主机部分含 `.`（域名/IPv4）或为 `localhost`/方括号 IPv6 时生效，此时 `@` 之后的路径/查询内容不剥离（`host.example:8080/a@b`、`registry.example:4873/@scope/pkg` 保持原样）；主机为单标签时（`user:1234`）按凭证剥离，避免「数字开头的密码 + `/`」泄漏；但 `@` 紧贴路径分隔符的内网 scoped registry 形态（`registry:4873/@babel/core`、`gitlab:8080/@scope/pkg`）按端口保留——该类 URL 不含用户名，剥离会截断正常地址。密码含 `;`/`,` 等 sub-delims 时按「到空白为止」的整段复判，并排的第二个 URL 不并入。

## 触发方式

| 触发方式     | 配置关键字                                | 适用场景                             |
| ------------ | ----------------------------------------- | ------------------------------------ |
| 手动触发     | `workflow_dispatch`                       | 按需验证、首次接入验证               |
| 代码推送触发 | `push.branches` / `pull_request.branches` | 合入主分支时自动检测                 |
| 定时任务触发 | `schedule.cron`                           | Nightly 流水线，每日定期检测跟踪趋势 |

## 输入参数

| 参数               | 必填 | 默认值                                      | 说明                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------ | ---- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| min-lines          | 否   | 10                                          | 重复代码检测阈值：连续代码块至少多少行才算一次重复（默认 10）                                                                                                                                                                                                                                                                                                                                                                 |
| exclude-dirs       | 否   | -                                           | 排除目录/文件列表，逗号分隔，支持通配符，不填时除内置排除目录外默认全量扫描                                                                                                                                                                                                                                                                                                                                                   |
| allowed-extensions | 否   | 50+ 常见代码扩展名，<br/>详情见「扫描范围」 | 允许的文件扩展名，逗号分隔。                                                                                                                                                                                                                                                                                                                                                                                                  |
| output             | 否   | metrics.json                                | 结果输出文件路径                                                                                                                                                                                                                                                                                                                                                                                                              |
| repository         | 否   | -（推断）                                   | 目标仓标识（多仓模式，与 checkout 参数同名）。完整 `.git` URL 或 `owner/name` 短写（其他形态入口即报错，残缺 URL 如 `https://gitcode.com/` 亦判非法）；非空时作为上报 gitUrl（短写按扫描根 remote host 拼完整 URL）；缺省从扫描根 git remote 推断                                                                                                                                                                             |
| ref                | 否   | -（推断）                                   | 目标仓引用（多仓模式，与 checkout 参数同名，分支 / tag / commitId 三形态）。ref 值先解析为**所属分支**再上报 branchName：分支名原样上报，tag / commitId 按「分支顶端命中 → 默认分支 → 字典序首个」解析（解析不到回落默认分支并告警，`[branch]` 日志给出依据与候选）；缺省推断链：分支名 → tag 名 → 短 sha → 平台分支兜底（tag / 短 sha 命中后同样解析到所属分支，短 sha 仅多仓/目标仓模式启用，单仓 PR 事件回落平台目标分支） |
| path               | 否   | ./                                          | 源码扫描根目录，相对 workspace 路径（与 checkout 参数同名，'./' 与 '.' 视同未提供）。目录不存在即报错；解析（含符号链接）后必须位于工作区内，越界即报错                                                                                                                                                                                                                                                                       |
| apig-app-key       | 否   | -                                           | **已废弃**：APIG 网关 AppKey（AK）。请使用新的 OIDC 认证方式（见下方「上传认证」），无需任何凭证                                                                                                                                                                                                                                                                                                                              |
| apig-app-secret    | 否   | -                                           | **已废弃**：APIG 网关 AppSecret（SK），与 apig-app-key 配套。请使用新的 OIDC 认证方式，无需任何凭证                                                                                                                                                                                                                                                                                                                           |
| obs-ak             | 否   | -                                           | **已废弃**：OBS 访问密钥 AK。请使用新的 OIDC 认证方式，无需任何凭证                                                                                                                                                                                                                                                                                                                                                           |
| obs-sk             | 否   | -                                           | **已废弃**：OBS 访问密钥 SK，与 obs-ak 配套。请使用新的 OIDC 认证方式，无需任何凭证                                                                                                                                                                                                                                                                                                                                           |

上传功能默认开启：全量上报文件（元数据 + 总体指标 + fileDetails + identicalFileDetails + duplicationOccurrences）先上传到 OBS，再通过 APIG 接口上报元数据与 OBS 下载链接。

### 上传认证

上传功能默认开启，插件使用OIDC 联邦认证，无需任何凭证。已适配 OIDC 的 workflow 示例：

```yaml
permissions:
  id-token: write
```

### 扫描范围（文件过滤规则）

文件按"三段式"规则决定是否参与扫描，优先级从高到低：

1. **文件名特例（始终放行）**：`CMakeLists.txt`、`Makefile`、`GNUMakefile`、`Dockerfile`、`Jenkinsfile`、`Rakefile`、`Gemfile`、`build`、`build.bazel`、`WORKSPACE` 等按文件名识别的构建/入口文件，不受扩展名白名单限制。
2. **`allowed-extensions` 显式指定（覆盖式）**：用户指定扩展名后，扫描范围 = 指定扩展名 + 文件名特例，**不再叠加缺省白名单**。例如指定 `.h,.cpp`，则只扫描这两类扩展名的文件（外加 CMakeLists.txt 等特例文件）。
3. **缺省代码扩展名白名单（未配置 `allowed-extensions` 时生效）**：内置 50+ 常见代码扩展名（C/C++、Java、Python、JS/TS、Go、Rust、Shell、JSON/XML/YAML 等数据配置，以及 `.gn`/`.gni`/`.prelds` 等 OHOS 构建体系脚本），避免二进制、文档等非代码文件干扰度量。

**目录剪枝**：上述规则只针对文件；目录层面默认自动排除版本控制与 IDE 私有目录（`.git`、`.svn`、`.hg`、`.idea`、`.vscode`），其下文件不参与任何指标计算；其余隐藏目录（如平台流水线的 `.gitcode`、`.github`）正常参与扫描。需要排除更多目录请使用 `exclude-dirs`。

### 排除规则（exclude-dirs）

`exclude-dirs` 用逗号分隔，支持通配符，大小写敏感，匹配目标为条目相对扫描根的路径：

| 写法                                                     | 匹配范围                                         |
| -------------------------------------------------------- | ------------------------------------------------ |
| 裸名称（如 `test.ts`、`docs`）                           | 仅扫描根顶层同名条目                             |
| 通配符名称（如 `*.test.js`、`*test*`）                   | 任意层级同名条目                                 |
| 路径（如 `src/opensource/grapesjs`、`src/opensource/*`） | 锚定扫描根，匹配相对路径，命中目录即整棵子树剪枝 |

通配符说明：`*` 匹配单段内任意字符（不含 `/`）、`**` 跨目录、`?` 单字符、`[abc]`/`[!abc]` 字符类。前导 `/` 为可选锚定写法（`/test.ts` 仅匹配顶层），尾部 `/` 忽略（`docs/` ≡ `docs`）。目录与文件统一适用同一条规则。

示例：`exclude-dirs: "*.test.js,src/opensource/*"` 排除任意层级的 `.test.js` 文件和 `src/opensource` 直属子目录。

## 输出

**action outputs（仅 GitHub Actions）**

GitHub Actions 下通过 `core.setOutput` 输出以下键，可在后续步骤以 `steps.<id>.outputs.<name>` 引用。GitCode 不输出这些英文键，避免与下方中文概览行在结果面板重复展示。

> **GitCode 侧获取指标的方式**：GitCode Actions 不提供上述英文 action outputs（回到 !52 之前的行为），如需在后续步骤消费指标，可通过以下任一方式获取：
>
> - **中文概览键**：读取 `ATOMGIT_OUTPUT` 中的中文键（如 `代码规模（codeScale）`、`总代码重复率（totalCodeDuplicationRate）`），详见下方「概览输出」；
> - **运行摘要**：查看流水线 summary 页面（`ATOMGIT_STEP_SUMMARY`）中的指标概览；
> - **metrics.json 产物**：插件生成的 `metrics.json` 包含全量指标与明细，可作为构建产物供下游步骤读取。

| 输出                        | 说明                     |
| --------------------------- | ------------------------ |
| code-scale                  | 代码规模（有效代码行数） |
| avg-function-loc            | 平均函数代码行数         |
| avg-cyclomatic-complexity   | 平均圈复杂度             |
| total-code-duplication-rate | 代码重复率（%）          |
| total-file-duplication-rate | 文件重复率（%）          |

### 概览输出（ATOMGIT_OUTPUT）

扫描完成后，插件会将每项指标通过 `ATOMGIT_OUTPUT` 输出为独立的键值对，便于工作流页面直接查看概览（不含明细）。每项指标的标识为 中文名（英文名），按顺序排列为：代码规模（codeScale）、平均代码行数（avgFunctionLoc）、平均圈复杂度（avgCyclomaticComplexity）、总代码重复率（totalCodeDuplicationRate）、总文件重复率（totalFileDuplicationRate）。重复率指标为带 `%` 的百分数。

GitCode Actions 只写上述中文概览键与下方「扫描结果链接」，不再写 `code-scale` 等英文 action outputs 键。

当被测代码没有可识别的函数（lizard 不支持的语言、纯配置/文本仓等，函数总数为 0）时，「平均代码行数」与「平均圈复杂度」属于不适用指标，概览输出、运行摘要与平台分支管理页统一展示 `--`，不会输出 `0`；GitHub 对应的 action 输出 `avg-function-loc` / `avg-cyclomatic-complexity` 为空字符串。

| 输出标识                                   | 值     |
| ------------------------------------------ | ------ |
| `代码规模（codeScale）`                    | `2025` |
| `平均代码行数（avgFunctionLoc）`           | `12.5` |
| `平均圈复杂度（avgCyclomaticComplexity）`  | `3.2`  |
| `总代码重复率（totalCodeDuplicationRate）` | `0.5%` |
| `总文件重复率（totalFileDuplicationRate）` | `1.2%` |

#### 平台详情链接输出

上报成功后，插件输出 1 条该扫描仓在 openLiBing 平台分支管理页的跳转链接（固定 1 行）；运行日志（`core.info`）同时打印实际链接便于查看。

输出标识为`扫描结果url`，示例：

```text
扫描结果url=https://www.openlibing.com/apps/repos?projectId=3&platforms=gitcode&repoUrlLike=test%2Frepo&branchNameLike=master
```

仓未录入 openLiBing 平台或分支未登记时，不输出链接，改为输出提示行（文案由服务端返回，插件不硬编码）：

```text
扫描结果=当前仓未录入openLiBing平台，无法生成跳转链接，请先联系SRE完成代码仓录入。
```

```text
扫描结果=当前分支未录入openLiBing平台，请前往openLiBing平台同步最新分支
```

> **说明**
>
> - 链接由服务端拼接，同一代码仓关联多个项目时，固定输出查询第一个项目对应的 1 条链接（不输出多链接）。
> - 链接落地页展示的指标数据恒为该分支**最新一次成功检测结果**，非历史流水线运行数据。
> - 上报失败或链接构建异常时既不输出链接也不输出提示；写入失败时跳过输出，不影响上报结果。

## 依赖

- **scc** — 代码行数统计（内置二进制包）
- **lizard** — 计算函数数、函数代码行数与圈复杂度（Python 包，运行时自动安装）
- **重复代码与文件重复检测** — 插件内置实现，无需额外依赖
