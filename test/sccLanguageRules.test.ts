/**
 * scc 语言规则解析单测：resolveSccLanguage 的语言名 / 文件名 / 扩展名 / shebang 解析路径，
 * 含多段扩展名（a.d.ts、a.blade.php）与多候选选主语言（primary），与 scc DetectLanguage 口径一致。
 */
const { test, expect } = require('@jest/globals');
const {
  SCC_RAW_RULES,
  SCC_LANGUAGE_RULES,
  SCC_FILENAME_LANGUAGES,
  SCC_EXTENSION_LANGUAGES,
  SCC_SHEBANG_LANGUAGES,
  resolveSccLanguage
} = require('../src/utils/sccLanguageRules');

test('languageName 命中时直接返回对应规则，未知语言名按文件名继续解析', () => {
  expect(resolveSccLanguage('a.py', 'JavaScript').name).toBe('JavaScript');
  // 原型成员名不是自有属性，不能当作语言名命中
  expect(resolveSccLanguage('a.py', 'constructor').name).toBe('Python');
  expect(SCC_LANGUAGE_RULES['Python'].primary).toBe(true);
});

test('文件名映射优先于扩展名（Makefile / Dockerfile），大小写不敏感', () => {
  expect(resolveSccLanguage('Makefile').name).toBe('Makefile');
  expect(resolveSccLanguage('path/to/DOCKERFILE').name).toBe('Dockerfile');
  expect(resolveSccLanguage('.gitignore').name).toBe('gitignore');
});

test('扩展名解析对齐 scc getExtension：多段扩展名取最后两段、多候选选主语言', () => {
  expect(resolveSccLanguage('a.ts').name).toBe('TypeScript');
  expect(resolveSccLanguage('a.h').name).toBe('C Header');
  expect(resolveSccLanguage('a.d.ts').name).toBe('TypeScript Typings');
  expect(resolveSccLanguage('a.blade.php').name).toBe('Blade template');
  expect(resolveSccLanguage('a.tf.json').name).toBe('Terraform');
  // 完整文件名扩展名键（CMakeLists.txt 归一为 cmakelists.txt）
  expect(resolveSccLanguage('CMakeLists.txt').name).toBe('CMake');
  // 前两段均未命中时继续退化到最后一段（a.foo.ts → foo.ts → ts）
  expect(resolveSccLanguage('a.foo.ts').name).toBe('TypeScript');
  // 候选集合都没有 primary 时取排序后的第一个
  expect(resolveSccLanguage('a.v').name).toBe('Coq');
  // 未知扩展名返回 null
  expect(resolveSccLanguage('a.unknownext')).toBeNull();
});

test('普通对象下标不会命中 Object 原型成员', () => {
  expect(resolveSccLanguage('a.constructor')).toBeNull();
  expect(resolveSccLanguage('a.__proto__')).toBeNull();
  expect(resolveSccLanguage('', 'toString')).toBeNull();
});

test('无扩展名文件按 shebang 识别语言，命令区分大小写', () => {
  expect(resolveSccLanguage('script', undefined, '#!/usr/bin/env node\nconsole.log(1)\n').name).toBe('JavaScript');
  expect(resolveSccLanguage('script', undefined, '#!/bin/bash\necho hi\n').name).toBe('BASH');
  expect(resolveSccLanguage('script', undefined, '#!/usr/bin/env Rscript\nx <- 1\n').name).toBe('R');
  // 无 #! 或未知 shebang 返回 null
  expect(resolveSccLanguage('script', undefined, 'echo hi\n')).toBeNull();
  expect(resolveSccLanguage('script', undefined, '#!/usr/bin/env nosuchcmd\n')).toBeNull();
  // 以点开头且仅一个点的文件名（如 .hidden）也走 shebang 分支
  expect(resolveSccLanguage('.hidden', undefined, '#!/usr/bin/env bash\n').name).toBe('BASH');
  expect(resolveSccLanguage('.hidden')).toBeNull();
  expect(resolveSccLanguage('script')).toBeNull();
  // shebang 后没有任何命令（如 "#!" 空行）返回 null
  expect(resolveSccLanguage('script', undefined, '#!\n')).toBeNull();
});

test('数据表完整性：原始规则结构合法，文件名 / 扩展名 / shebang 映射均指向已定义语言', () => {
  const isNonEmptyString = (value: any) => typeof value === 'string' && value.length > 0;
  const rawLanguageNames = Object.keys(SCC_RAW_RULES);
  expect(rawLanguageNames.length).toBeGreaterThan(0);
  expect(Object.keys(SCC_LANGUAGE_RULES).sort()).toEqual(rawLanguageNames.sort());

  for (const name of rawLanguageNames) {
    const raw = SCC_RAW_RULES[name];
    expect(Array.isArray(raw)).toBe(true);
    expect(raw).toHaveLength(5);
    expect(Array.isArray(raw[0])).toBe(true);
    expect(Array.isArray(raw[1])).toBe(true);
    expect(Array.isArray(raw[2])).toBe(true);
    expect(typeof raw[3]).toBe('number');
    expect(isNonEmptyString(raw[4])).toBe(true);
    for (const lineComment of raw[0]) {
      expect(isNonEmptyString(lineComment)).toBe(true);
    }
    for (const pair of raw[1]) {
      expect(Array.isArray(pair)).toBe(true);
      expect(pair).toHaveLength(2);
      expect(isNonEmptyString(pair[0])).toBe(true);
      expect(isNonEmptyString(pair[1])).toBe(true);
    }
    for (const quote of raw[2]) {
      expect(Array.isArray(quote)).toBe(true);
      expect(quote).toHaveLength(3);
      expect(isNonEmptyString(quote[0])).toBe(true);
      expect(isNonEmptyString(quote[1])).toBe(true);
      expect(typeof quote[2]).toBe('number');
    }
  }

  for (const [fileName, language] of Object.entries(SCC_FILENAME_LANGUAGES) as [string, string][]) {
    expect(fileName).toBe(fileName.toLowerCase());
    expect(SCC_LANGUAGE_RULES[language]).toBeDefined();
  }
  for (const [ext, candidates] of Object.entries(SCC_EXTENSION_LANGUAGES) as [string, string[]][]) {
    expect(ext).toBe(ext.toLowerCase());
    expect(Array.isArray(candidates)).toBe(true);
    expect(candidates.length).toBeGreaterThan(0);
    for (const language of candidates) {
      expect(SCC_LANGUAGE_RULES[language]).toBeDefined();
    }
  }
  for (const [command, language] of Object.entries(SCC_SHEBANG_LANGUAGES) as [string, string][]) {
    expect(SCC_LANGUAGE_RULES[language]).toBeDefined();
    // 映射的键与解析出的命令一致（仅提示性检查，不约束大小写）
    expect(typeof command).toBe('string');
  }
});

export {};
