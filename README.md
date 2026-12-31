# code-metrics-action

代码度量扫描插件，检测代码规模、平均函数代码行数、平均圈复杂度、代码重复率和文件重复率，帮助团队量化代码质量与重复度。

## 功能

| 指标             | 说明                                     | 支持语言                 |
| ---------------- | ---------------------------------------- | ------------------------ |
| 代码规模         | 有效代码行数                             | 200+ 种（scc 驱动）      |
| 平均函数代码行数 | 函数体有效代码行的算术平均值（scc 计数） | 26 种（lizard 识别函数） |
| 平均圈复杂度     | 函数级圈复杂度的算术平均值               | 同上（lizard 驱动）      |
| 代码重复率       | 重复代码行占有效代码行的百分比           | 语言无关                 |
| 文件重复率       | 内容完全一致文件占总文件数的百分比       | 语言无关                 |

> 💡 **统计口径说明**：参与统计的文件集与所有代码量均以 `scc` 为唯一来源——代码规模、函数代码行、重复率的分子与分母全部取 `scc` 的计数结果；函数的识别与起止行由 `lizard` 提供，两项重复率由内置文本比对定位。因此**能完整产出全部 5 项指标的语言**即 `scc 与 lizard` 的支持交集。`lizard` 未覆盖的语言仍可统计代码规模与两项重复率，但无法产出函数级指标。

`lizard` 支持（可完整扫描 5 项指标）的 26 种语言：

```text
C/C++  C#  Java  JavaScript/JSX  TypeScript/TSX  Python  Ruby  PHP  Go  Rust
Kotlin  Scala  Swift  Objective-C  Lua  Perl  R  PL/SQL  Vue.js  Erlang
Fortran  GDScript  Solidity  Structured Text  TTCN-3  Zig
```

> 上述 26 种语言是 `scc` 文件集中能完整产出 5 项指标的子集；文件集中的其他语言（Shell、JSON/XML/YAML、Markdown 等）仅统计代码规模与重复率。

## 指标说明

- **有效代码行**：`scc` 判定的非空非注释代码行。C/C++ 预处理指令（`#include`/`#define` 等）计入代码行。
- **函数体有效代码行**：不包含函数名和函数参数在内由 `scc` 计数的有效代码行。
- **重复代码**：非空非注释源代码行连续 10 行相同的代码片段即为重复代码（import 行也计入）。
- **代码重复率**：重复代码行占有效代码行的百分比。
- **文件级代码重复率**：将该文件的代码与代码仓中所有文件的代码进行比对，重复代码行数占该文件有效代码行数的百分比。
- **总文件重复率**：内容完全一致的文件数 ÷ 仓库总文件数 × 100%。若文件 A 与文件 B 内容完全一致，则 A 和 B 均计入分子（共 2 个文件），源文件本身也计入比率。scc 有效代码行为 0 的空文件/纯注释文件不参与分子统计。

### 统计口径

所有涉及代码量的指标统一采用 `scc` 口径，保证各项指标之间可以相互校验：

- **文件集**：参与统计的文件 = `scc --by-file --no-gitignore` 识别出的文件，经内置默认排除目录与 `exclude-dirs` 过滤后的集合；`allowed-extensions` 配置时通过 scc `--include-ext` 交给 scc 过滤候选文件。`scc` 不识别的文件（例如 `.prelds`）不参与任何指标。函数级指标与重复率只在该文件集上计算。scc 默认排除的锁文件（如 `package-lock.json`、`pnpm-lock.yaml`、`yarn.lock`、`Cargo.lock`、`Podfile.lock`、`pubspec.lock`）不会被识别，不计入任何指标。
- **代码规模**：文件集内各文件 `scc` 有效代码行之和；代码总行数（含注释与空行）同样只统计文件集内文件。
- **函数代码行**：以 `lizard` 识别出的每个函数的起止行为边界，截取函数体（不含定义行）后交由 `scc` 按原文件类型计数，所得有效代码行即为该函数的函数代码行；平均函数代码行数为全部函数的算术平均值。
- **代码重复率**：重复块由内置文本比对定位，分子为各文件重复物理行经 `scc` 计数的有效代码行之和，分母为代码规模。
- **总文件重复率**：分子为内容完全一致的文件数（scc 有效代码行为 0 的空文件/纯注释文件不参与分子），分母为文件集大小。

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
        uses: openlibing/code-metrics-action@v1.1.2
        with:
          # 可选：排除指定目录/文件，不传 exclude-dirs 时除内置排除目录外默认全量扫描
          # exclude-dirs: "node_modules,target,dist,.git,.github,.mvn"
          # 可选：指定扫描的文件扩展名（覆盖式：透传 scc --include-ext，只扫指定扩展名）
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
        uses: openlibing/code-metrics-action@v1.1.2
        with:
          # 可选：排除指定目录/文件，不传 exclude-dirs 时除内置排除目录外默认全量扫描
          # exclude-dirs: "node_modules,target,dist,.git,.gitcode,.mvn,.trae,vendor"
          # 可选：指定扫描的文件扩展名（覆盖式：透传 scc --include-ext，只扫指定扩展名）；
          # 不传时不做扩展名过滤，以 scc 识别出的文件集为准
          # allowed-extensions: ".c,.cpp,.h"
```

## 统一 CI 仓多仓批量模式（v1.1.0+）

除单仓模式（在目标仓自身配置 workflow）外，v1.1.0 起支持**统一 CI 仓**：在一个 CI 仓配置一条流水线，通过 `strategy.matrix` 并发扫描多个目标仓并准确上报——每个 job 的上报数据归因到该 job 扫描的**目标仓**，而非 CI 仓。

三个新增输入全部可选，缺省时单仓自扫行为不变；多仓场景优先从扫描根 git 元数据推断归因：

| 输入         | 作用                                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------- |
| `repository` | 目标仓标识，完整 `.git` URL 或 `owner/name` 短写。非空时作为上报 gitUrl；缺省从扫描根 git remote 推断               |
| `ref`        | 目标仓引用，**只支持分支名**。传 tag / commitId 时仍会检出并扫描，但告警后跳过上报；缺省按「分支名 → 平台分支」推断 |
| `path`       | 源码扫描根目录，缺省 `./`（与 checkout 的 `path` 同名同义）。目录不存在或越出工作区即报错                           |

**关键约定**：`path` 一般不用写——checkout 落在工作区根时，插件输入可以全部缺省，自动从扫描根推断。只有同一 job 里 checkout 到子目录时，才需要把 `path` 写成与 checkout 一致的值。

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
          include: # 扫描范围在此直接维护；repository = 完整 .git URL；ref 必填，只支持分支名（tag/commitId 会告警并跳过上报）；path 缺省不写（checkout 落 ./）
            - repository: https://gitcode.com/openlibing/openlibing-cicd.git
              ref: master
      steps:
        - name: checkout-target # repository 传完整 .git URL
          uses: checkout
          with:
            repository: ${{ matrix.repository }}
            ref: ${{ matrix.ref }}
        - name: code-metrics-scan
          uses: openlibing/code-metrics-action@v1.1.2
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
          include: # 扫描范围在此直接维护；repository = owner/name 短写；ref 必填，只支持分支名（tag/commitId 会告警并跳过上报）；path 缺省不写（checkout 落 ./）
            - repository: openlibing/openlibing-cicd
              ref: master
      steps:
        - name: checkout-target # actions/checkout 的 repository 只接受 owner/name 短写
          uses: actions/checkout@v4
          with:
            repository: ${{ matrix.repository }}
            ref: ${{ matrix.ref }}
        - name: code-metrics-scan
          uses: openlibing/code-metrics-action@v1.1.2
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
            MATRIX=$(node -e "const r=require('./scan-config/repos.json').repos; if(!Array.isArray(r)||!r.length||r.length>256) throw new Error('repos.json 需 1-256 条'); for(const x of r){ if(!/^[\w.-]+\/[\w.-]+$/.test(x.repository||'')||!/^[\w][\w.\/-]*$/.test(x.ref||'')||x.ref.includes('..')) throw new Error('repository/ref 非法: '+JSON.stringify(x)); } process.stdout.write(JSON.stringify(r.map(x=>({repo_name:x.repository.split('/').pop(),repository:x.repository,ref:x.ref}))))")
            echo "matrix=$MATRIX" >> "$GITHUB_OUTPUT"
    metrics-scan:
      needs: setup
      runs-on: ubuntu-latest
      name: scan-${{ matrix.repo_name }} # GitHub 支持 name 表达式，job 显示仓名
      strategy:
        fail-fast: false
        matrix:
          include: ${{ fromJSON(needs.setup.outputs.matrix) }}
      steps:
        - name: checkout-target
          uses: actions/checkout@v4
          with:
            repository: ${{ matrix.repository }}
            ref: ${{ matrix.ref }}
            # path 不写 → 落工作区根 ./
        - name: code-metrics-scan
          uses: openlibing/code-metrics-action@v1.1.2
          # 插件输入全缺省：gitUrl / branchName / commitId 从扫描根 git 元数据推断即目标仓（与 GitCode 版一致）
  ```

  配套 `scan-config/repos.json`（`repository` 存 `owner/name` 短写，`ref` 只支持分支名，tag / commitId 会告警并跳过上报）：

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

  说明：`repos.json` 条目字段与 `actions/checkout` 同名，`repository` 填 `owner/name` 短写；setup 逐条校验并派生 `repo_name`，scan job 用 `matrix.include` 消费。

**分支归因**：服务端按分支登记扫描记录，因此 `ref` **只支持分支名**，`branchName` 上报的就是该分支：

1. `ref` 为分支名 → 原样上报；远程跟踪写法 `origin/x` / `upstream/x` / `<remote>/x`（本地 ref 清单中存在对应的 `x` 分支时）归一为 `x` 再上报。
2. `ref` 为 tag 或 commitId（含完整 40 位 sha）→ **扫描照常执行**，工作流日志输出 `warning` 说明「tag / commitId 无法上传到 openLiBing 平台」，**跳过上报**；总体扫描结果仍在工作流输出中可见。
3. `ref` 在本地查不到对应分支（拼错、或该仓尚未 fetch）→ 同样告警并跳过上报，避免把数据挂到错误分支。

为什么不做 tag / commitId → 分支的推断：同一个 commit 可能同时是多个分支的祖先（如已合入的 PR 分支仍指向该提交），任何推断都可能把数据登记到用户并未扫描的分支上，属于错误归因；因此宁可不报也不报错分支。

**约束**：

- `ref` 必须是合法的 git 引用名，非法值（含 `..`、`~`、`^`、`:`、空白与不可见字符等）不会进入 git 参数，并跳过上报。
- **归因自检**：解析出的提交与扫描根 `HEAD` 不一致时输出 `warning`，提示 checkout 的 `ref`/`path` 可能未指向目标仓；`commitId` 始终以扫描根为准。
- 日志中的 git 错误信息会先剔除 URL 内嵌凭证。

## 触发方式

| 触发方式     | 配置关键字                                | 适用场景                             |
| ------------ | ----------------------------------------- | ------------------------------------ |
| 手动触发     | `workflow_dispatch`                       | 按需验证、首次接入验证               |
| 代码推送触发 | `push.branches` / `pull_request.branches` | 合入主分支时自动检测                 |
| 定时任务触发 | `schedule.cron`                           | Nightly 流水线，每日定期检测跟踪趋势 |

## 输入参数

| 参数               | 必填 | 默认值       | 说明                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | ---- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| min-lines          | 否   | 10           | 重复代码检测阈值：连续代码块至少多少行才算一次重复（默认 10）                                                                                                                                                                                                                                                                                                                                                                                |
| exclude-dirs       | 否   | -            | 排除目录/文件列表，逗号分隔，支持通配符，不填时除内置排除目录外默认全量扫描                                                                                                                                                                                                                                                                                                                                                                  |
| allowed-extensions | 否   | -（不限制）  | 允许的文件扩展名列表，逗号分隔；直接透传 scc `--include-ext` 由 scc 过滤候选文件，留空时以 scc 文件集为准                                                                                                                                                                                                                                                                                                                                    |
| output             | 否   | metrics.json | 结果输出文件路径                                                                                                                                                                                                                                                                                                                                                                                                                             |
| repository         | 否   | -（推断）    | 目标仓标识（多仓模式，与 checkout 参数同名）。完整 `.git` URL 或 `owner/name` 短写（其他形态入口即报错，残缺 URL 如 `https://gitcode.com/` 亦判非法）；非空时作为上报 gitUrl（短写按扫描根 remote host 拼完整 URL）；缺省从扫描根 git remote 推断                                                                                                                                                                                            |
| ref                | 否   | -（推断）    | 目标仓引用（多仓模式，与 checkout 参数同名）。**只支持分支名**：分支名原样上报；传 tag / commitId 时仍会检出并扫描，但日志告警「无法上传到 openLiBing 平台」并**跳过上报**（平台按分支登记记录）；本地查不到对应分支时同样告警并跳过上报，避免错误归因。缺省推断链：分支名 → 平台分支兜底（单仓 PR 事件回落平台目标分支）；未传 ref 但检出的是 tag / 短 sha 时同样告警并跳过上报。扫描根没有 `.git`（无法本地探测）时按分支 best effort 处理 |
| path               | 否   | ./           | 源码扫描根目录，相对 workspace 路径（与 checkout 参数同名，'./' 与 '.' 视同未提供）。目录不存在即报错；解析（含符号链接）后必须位于工作区内，越界即报错                                                                                                                                                                                                                                                                                      |
| apig-app-key       | 否   | -            | **已废弃**：APIG 网关 AppKey（AK）。请使用新的 OIDC 认证方式（见下方「上传认证」），无需任何凭证                                                                                                                                                                                                                                                                                                                                             |
| apig-app-secret    | 否   | -            | **已废弃**：APIG 网关 AppSecret（SK），与 apig-app-key 配套。请使用新的 OIDC 认证方式，无需任何凭证                                                                                                                                                                                                                                                                                                                                          |
| obs-ak             | 否   | -            | **已废弃**：OBS 访问密钥 AK。请使用新的 OIDC 认证方式，无需任何凭证                                                                                                                                                                                                                                                                                                                                                                          |
| obs-sk             | 否   | -            | **已废弃**：OBS 访问密钥 SK，与 obs-ak 配套。请使用新的 OIDC 认证方式，无需任何凭证                                                                                                                                                                                                                                                                                                                                                          |

上传功能默认开启：全量上报文件（元数据 + 总体指标 + fileDetails + identicalFileDetails + duplicationOccurrences）先上传到 OBS，再通过 APIG 接口上报元数据与 OBS 下载链接。

**扫描失败策略**：整个插件的扫描视为一个整体，任一指标探测器失败（包括 lizard 安装/运行失败、scc 不可用或输出不可解析、重复检测读文件或统计失败等）时，本次插件执行直接失败并在日志中说明失败原因，不会继续上报残缺指标；指标上报失败同样按插件执行失败处理；仓内没有可分析文件/函数而指标不适用（例如纯文档仓的平均函数代码行数为空）属于正常数据，不属于失败。

### 上传认证

上传功能默认开启，插件使用OIDC 联邦认证，无需任何凭证。已适配 OIDC 的 workflow 示例：

```yaml
permissions:
  id-token: write
```

### 扫描范围（文件过滤规则）

文件集以 `scc` 为唯一来源，按以下顺序过滤：

1. **`scc` 识别的文件**：`scc --by-file --no-gitignore` 识别出的全部文件进入候选集；`scc` 不识别的文件（例如 `.prelds`）不参与任何指标。Markdown、JSON/YAML、HTML 等 `scc` 识别的文本类型默认也计入代码规模与重复率，如需排除请配置 `allowed-extensions` 或 `exclude-dirs`。
2. **目录剪枝**：默认自动排除版本控制与 IDE 私有目录（`.git`、`.svn`、`.hg`、`.idea`、`.vscode`），其下文件不参与任何指标计算；其余隐藏目录（如平台流水线的 `.gitcode`、`.github`）正常参与扫描。需要排除更多目录请使用 `exclude-dirs`。
3. **`allowed-extensions` 显式指定（覆盖式）**：直接透传给 `scc --include-ext`，扫描范围与 `scc --include-ext <扩展名> <扫描源>` 的结果一致，**不叠加任何缺省白名单**，也不额外保留文件名特例。扩展名以逗号分隔（可带或不带前导 `.`），插件统一转小写后传给 scc。例如指定 `.h,.cpp`，只扫描这两类扩展名；`Makefile`、`CMakeLists.txt` 等按文件名识别的文件不会因扩展名列表被额外保留。

**`.gitignore` / `.ignore` / `.sccignore` 不生效**：扫描范围只由上面的文件规则、目录剪枝与 `exclude-dirs` 决定，不读取仓库的 `.gitignore` / `.ignore` / `.sccignore`（scc 统计使用 `--no-gitignore` / `--no-ignore` / `--no-scc-ignore`）。被这些文件命中的代码文件仍会参与代码规模、重复率及函数级指标统计；如需排除，请显式配置 `exclude-dirs`。

**`.sccconfig` 与 `SCC_CONFIG_PATH` 不生效**：插件调用 scc 时统一传入 `--no-config`（scc 4.x），禁用扫描现场 `.sccconfig` 与 `SCC_CONFIG_PATH` 的隐式配置加载，避免外部配置改变代码规模与重复率统计口径。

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

`ref` 为 tag / commitId 或本地查不到分支时，**跳过上报**，同样不输出链接，由插件硬编码输出固定提示行（不走服务端）：

```text
扫描结果=本次未上报：ref=<value> 指向 tag。tag 无法上传到 openLiBing 平台（服务端按分支登记扫描记录），本次仅执行扫描并输出结果，跳过上报；如需上报请改用分支名
```

> **说明**
>
> - 链接由服务端拼接，同一代码仓关联多个项目时，固定输出查询第一个项目对应的 1 条链接（不输出多链接）。
> - 链接落地页展示的指标数据恒为该分支**最新一次成功检测结果**，非历史流水线运行数据。
> - 上报失败或链接构建异常时既不输出链接也不输出提示；写入失败时跳过输出，不影响上报结果。

## 修复说明（v1.1.2）

v1.1.2 修复代码量统计口径不一致的问题：此前 scc、lizard、duplication 三种探测器各自收集文件，函数代码行取 lizard 的 NLOC，导致各项指标口径不一致。本次统一为 scc 口径。修复后以下统计结果会变化，请留意：

- **文件集变化**：默认参与统计的文件改为 `scc` 识别的全部文件（再经默认排除目录与 `exclude-dirs` 过滤），不再使用插件内置的扩展名白名单。原先未被白名单覆盖但被 scc 识别的文件（如 Markdown、SVG、LD Script 等）会进入统计；如需保持旧范围，请配置 `allowed-extensions`（旧默认白名单见下方清单）。注意 `.cfg`、`.conf`、`.prelds` 不在 scc 语言表内，即使配置 `allowed-extensions` 也无法恢复统计。
- **`allowed-extensions` 语义变化**：改为透传 `scc --include-ext`，不再额外保留 `Makefile`、`CMakeLists.txt` 等文件名特例；配置扩展名后这些无扩展名/特殊文件名可能被 scc 排除。
- **旧默认扩展名清单**：`.c` `.h` `.cpp` `.hpp` `.cc` `.cxx` `.hxx` `.inl` `.cu` `.cuh` `.java` `.cs` `.go` `.rs` `.swift` `.kt` `.kts` `.scala` `.groovy` `.py` `.rb` `.php` `.pl` `.pm` `.lua` `.r` `.jl` `.dart` `.m` `.mm` `.tcl` `.asm` `.s` `.js` `.mjs` `.cjs` `.ts` `.tsx` `.jsx` `.vue` `.svelte` `.html` `.htm` `.css` `.scss` `.less` `.sh` `.bash` `.ps1` `.bat` `.cmd` `.gradle` `.json` `.xml` `.yml` `.yaml` `.toml` `.ini` `.cfg` `.conf` `.properties` `.sql` `.proto` `.cmake` `.mk` `.gn` `.gni` `.prelds`。
- **函数代码行口径变化**：改为将函数体切片交给 scc 计数，不再使用 lizard 的 NLOC；函数识别与起止行仍由 lizard 提供。
- **文件级 `filePath`**：扫描源位于 git 仓内时，上报路径相对 git 根（此前相对扫描源目录）；使用 `path` 子目录模式时请按仓根路径匹配。

## 依赖

- **scc** — 文件集识别与代码行数统计（所有代码量指标的唯一口径，运行时按 runner 架构从插件 release 的 `scc-bins-*` 发行版下载 `scc-linux-<arch>.tar.gz`，校验同名 `.sha256` 后解压到进程私有临时目录使用；后续升级 scc 只需新建对应版本 release，无需改代码）
  - 版本选择：默认选择 `scc-bins-*` 中版本号最高的发行版（升级 scc 只需新建对应版本 release）；需要可复现时可通过环境变量 `CODE_METRICS_SCC_TAG` 指定具体 tag（如 `scc-bins-4.1.0`），实际使用的 tag 会输出到运行日志
  - 离线或自备二进制：通过环境变量 `CODE_METRICS_SCC_PATH` 指定本地 scc 可执行文件（需 scc 4.x 及以上，以支持 `--no-config`、`--no-ignore`、`--no-scc-ignore` 参数）
- **lizard** — 识别函数、函数起止行与圈复杂度（Python 包，运行时自动安装）；函数代码行由函数体切片交给 scc 计数
- **重复代码与文件重复检测** — 插件内置实现，无需额外依赖
