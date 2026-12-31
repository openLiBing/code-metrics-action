/**
 * scc 语言规则表漂移检测：用真实 scc（SCC_REAL_BIN 或 CODE_METRICS_SCC_PATH 指定）核对
 * src/utils/sccLanguageRules.ts 的映射与 scc 4.1.0 的语言清单是否一致，防止升级 scc 时规则表漏同步。
 * 真实 scc 不可用（如 Windows 本地未指定路径）时整组跳过；SCC_REAL_REQUIRED=1 时必须真实执行。
 */
const { test, expect, describe } = require('@jest/globals');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');

const {
  SCC_LANGUAGE_RULES,
  SCC_FILENAME_LANGUAGES,
  SCC_EXTENSION_LANGUAGES,
  SCC_SHEBANG_LANGUAGES
} = require('../src/utils/sccLanguageRules');
const { SCC_COMMON_ARGS } = require('../src/utils/sccArgs');

// 与 scc-bins-* 发行版（运行时经 sccBinary 下载）声明的版本保持一致
const SCC_EXPECTED_VERSION = '4.1.0';
const sccBin = process.env.SCC_REAL_BIN || process.env.CODE_METRICS_SCC_PATH || '';

function runnable(cmd: string, args: string[]): boolean {
  try {
    childProcess.execFileSync(cmd, args, { stdio: 'ignore', timeout: 30000 });
    return true;
  } catch {
    return false;
  }
}

const available = Boolean(sccBin) && fs.existsSync(sccBin) && runnable(sccBin, ['--version']);
const required = process.env.SCC_REAL_REQUIRED === '1';
if (!available && required) {
  throw new Error(`[sccLanguageRulesDrift] 真实 scc 不可用：${sccBin} 不可执行`);
}
if (!available) {
  console.warn(`[sccLanguageRulesDrift] 真实 scc 不可用，跳过规则表漂移检测：${sccBin}`);
}

const describeIfRunnable = available ? describe : describe.skip;

describeIfRunnable('scc 语言规则表与真实 scc 一致（漂移检测）', () => {
  test(`scc 版本与规则表声明一致（${SCC_EXPECTED_VERSION}）`, () => {
    const version = childProcess.execFileSync(sccBin, ['--version'], { encoding: 'utf8' }).trim();
    // 与 scc-bins-* 发行版声明的版本做完整相等比较（14.1.0 不等于 4.1.0）
    expect(version.replace(/^scc version\s*/i, '').trim()).toBe(SCC_EXPECTED_VERSION);
  });

  test('语言清单与扩展名/文件名映射与 scc -l 输出一致', () => {
    const output = childProcess.execFileSync(sccBin, ['-l'], {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024
    });
    const sccLanguages = new Map<string, Set<string>>();
    for (const line of String(output).split(/\r?\n/)) {
      const matched = line.match(/^(.*)\s+\((.*)\)\s*$/);
      if (!matched) {
        continue;
      }
      sccLanguages.set(
        matched[1],
        new Set(matched[2] ? matched[2].split(',').filter(Boolean) : [])
      );
    }

    // 1) 语言集合一致
    expect([...sccLanguages.keys()].sort()).toEqual(Object.keys(SCC_LANGUAGE_RULES).sort());

    // 2) 每种语言的扩展名/文件名条目集合一致
    const localEntries = new Map<string, Set<string>>();
    const addEntry = (language: string, entry: string) => {
      if (!localEntries.has(language)) {
        localEntries.set(language, new Set());
      }
      localEntries.get(language)!.add(entry);
    };
    for (const [entry, language] of Object.entries(SCC_FILENAME_LANGUAGES as Record<string, string>)) {
      addEntry(language, entry);
    }
    for (const [entry, languages] of Object.entries(SCC_EXTENSION_LANGUAGES as Record<string, string[]>)) {
      for (const language of languages) {
        addEntry(language, entry);
      }
    }
    for (const language of new Set([...localEntries.keys(), ...sccLanguages.keys()])) {
      expect({
        language,
        entries: [...(localEntries.get(language) || new Set<string>())].sort()
      }).toEqual({
        language,
        entries: [...(sccLanguages.get(language) || new Set<string>())].sort()
      });
    }
  });

  test('shebang 解释器映射与 scc 实际识别结果一致', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scc-shebang-drift-'));
    try {
      const fileToCommand = new Map<string, string>();
      let index = 0;
      for (const command of Object.keys(SCC_SHEBANG_LANGUAGES as Record<string, string>)) {
        const fileName = `probe_noext_${index++}`;
        fs.writeFileSync(path.join(dir, fileName), `#!/usr/bin/env ${command}\nx\n`);
        fileToCommand.set(fileName, command);
      }
      const output = childProcess.execFileSync(
        sccBin,
        [...SCC_COMMON_ARGS, dir],
        { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 }
      );
      const detected = new Map<string, string>();
      for (const language of JSON.parse(String(output).trim())) {
        for (const file of language.Files || []) {
          detected.set(path.basename(file.Location || file.Name), language.Name);
        }
      }
      for (const [fileName, command] of fileToCommand) {
        expect({ command, detected: detected.get(fileName) }).toEqual({
          command,
          detected: (SCC_SHEBANG_LANGUAGES as Record<string, string>)[command]
        });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

export {};
