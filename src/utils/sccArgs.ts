/**
 * scc 通用 CLI 参数（代码规模与代码重复率共用，避免两处参数漂移）：
 * - -f json / --by-file：JSON 输出与文件级明细；
 * - --no-cocomo / --no-size：不需要 COCOMO 与体积统计；
 * - --no-gitignore / --no-ignore / --no-scc-ignore：不按 .gitignore / .ignore / .sccignore
 *   跳过文件，扫描范围只由插件文件规则与 exclude-dirs 决定；
 * - --no-config：禁用 scc 4.x 隐式读取 .sccconfig / SCC_CONFIG_PATH，避免现场配置改变扫描口径。
 */
export const SCC_COMMON_ARGS: readonly string[] = Object.freeze([
  '-f',
  'json',
  '--no-cocomo',
  '--no-size',
  '--by-file',
  '--no-gitignore',
  '--no-ignore',
  '--no-scc-ignore',
  '--no-config'
]);
