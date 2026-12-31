/**
 * 目录排除规则单测（文件集由 scc 产出，本模块只提供后置过滤规则）。
 */
const { test, expect } = require('@jest/globals');
import { FileCollector } from '../src/utils/fileCollector';

test('isExcluded：裸名称仅顶层匹配、通配符任意层级、路径锚定扫描根', () => {
  expect(FileCollector.isExcluded('docs', 'docs', ['docs'])).toBe(true);
  expect(FileCollector.isExcluded('test.ts', 'src/test.ts', ['test.ts'])).toBe(false);
  expect(FileCollector.isExcluded('a.test.js', 'src/a.test.js', ['*.test.js'])).toBe(true);
  expect(FileCollector.isExcluded('grapesjs', 'src/opensource/grapesjs', ['src/opensource/*'])).toBe(true);
  expect(FileCollector.isExcluded('docs', 'docs', ['docs/'])).toBe(true);
  expect(FileCollector.isExcluded('lib', 'src/lib', ['/lib'])).toBe(false);
});

test('isPathExcluded：任一祖先目录命中即整棵子树排除', () => {
  expect(FileCollector.isPathExcluded('go/test.go', ['go/'])).toBe(true);
  expect(FileCollector.isPathExcluded('cpp/part.cpp', ['cpp/**'])).toBe(true);
  expect(FileCollector.isPathExcluded('src/go/x.go', ['go/'])).toBe(false);
});

test('globToRegExp：* 不跨目录、** 跨目录、? 与字符类', () => {
  expect('src/a/b/test1.js').toMatch(FileCollector.globToRegExp('src/**/test?.js')!);
  expect('src/test12.js').not.toMatch(FileCollector.globToRegExp('src/**/test?.js')!);
  expect('a.js').toMatch(FileCollector.globToRegExp('*.js')!);
  expect('a/b.js').not.toMatch(FileCollector.globToRegExp('*.js')!);
  expect('a9.js').toMatch(FileCollector.globToRegExp('a[0-9].js')!);
});

test('globToRegExp：非法字符类与超限规则返回 null，不抛异常', () => {
  // 非法区间（[z-a]）不能让 new RegExp 抛异常中断扫描
  expect(FileCollector.globToRegExp('[z-a]')).toBeNull();
  // 超长模式与 globstar 层数超限直接拒绝，兜底正则回溯风险
  expect(FileCollector.globToRegExp('a'.repeat(FileCollector.MAX_GLOB_PATTERN_LENGTH + 1))).toBeNull();
  expect(
    FileCollector.globToRegExp(Array(FileCollector.MAX_GLOBSTAR_COUNT + 1).fill('**').join('/'))
  ).toBeNull();
  // isExcluded 跳过非法规则，不影响其他合法规则命中
  expect(FileCollector.isExcluded('docs', 'docs', ['[z-a]'])).toBe(false);
  expect(FileCollector.isExcluded('docs', 'docs', ['[z-a]', 'docs'])).toBe(true);
});

test('isDefaultExcludedDir 仅排除版本控制与 IDE 私有目录', () => {
  expect(FileCollector.isDefaultExcludedDir('.git')).toBe(true);
  expect(FileCollector.isDefaultExcludedDir('.idea')).toBe(true);
  expect(FileCollector.isDefaultExcludedDir('.gitcode')).toBe(false);
  expect(FileCollector.isDefaultExcludedDir('src')).toBe(false);
});

export {};
