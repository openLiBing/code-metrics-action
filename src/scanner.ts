const SlocDetector = require('./detectors/SlocDetector');
const LizardDetector = require('./detectors/LizardDetector');
const DuplicationDetector = require('./detectors/DuplicationDetector');
// 纯逻辑层模块以 ES import 引入，获得跨模块类型契约（strict 下不再退化为 any）
import { MetricsCalculator } from './calculators/MetricsCalculator';
// 纯类型导入：仅编译期使用，tsc / ncc 产物中都会被完全擦除
import type { ReportMetrics } from './calculators/MetricsCalculator';
import { summarizeError, redactAbsolutePaths } from './utils/errorSummary';
const CoderepoUploader = require('./uploaders/CoderepoUploader');
const ConfigLoader = require('./config/loader');
const Logger = require('./utils/logger');
const FileUtils = require('./utils/fileUtils');
const path = require('path');
const { sanitize } = require('./utils/sanitize');

/** 上传结果信息（成功/失败其一），仅在启用上传的分支挂载到扫描结果，供入口层输出 */
interface ScanUploadInfo {
  success: boolean;
  /** OBS 全量文件地址（成功时） */
  obsUrl?: string;
  /** 平台详情页跳转链接（成功且平台返回时） */
  detailLink?: string;
  /** 平台提示文案（成功且平台返回时） */
  tip?: string;
  /** 失败原因（失败时） */
  error?: string;
}

/** 扫描结果：上报格式化后的指标（复用 ReportMetrics 契约）+ 检测信息 + 可选上传结果 */
interface ScanResult extends ReportMetrics {
  detectionInfo: {
    startTime: string;
    endTime: string;
    durationMs: number;
    sources: string[];
    tools: {
      sloc: boolean;
      lizard: boolean;
      duplication: boolean;
    };
  };
  uploadInfo?: ScanUploadInfo;
}

// 将日期格式化为 yyyy-MM-dd HH:mm:ss
function formatDateTime(date: any) {
  // 固定按东八区输出：CI runner 容器时区多为 UTC，用本地组件取值会使检测时间比实际早 8 小时
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23'
  });
  // en-CA 输出形如 "2026-08-24, 11:05:29"，把逗号替换为空格统一为 yyyy-MM-dd HH:mm:ss
  return fmt.format(date).replace(',', '');
}

class MetricsScanner {
  config: any;
  logger: any;
  workingDir: string;
  slocDetector: any;
  lizardDetector: any;
  duplicationDetector: any;
  uploader: any;

  constructor(config: any = {}) {
    this.config = config;
    this.logger = new Logger();
    this.workingDir = config.workingDir || process.cwd();

    const allowedExtensions = config.allowedExtensions || [];

    this.slocDetector = new SlocDetector({
      excludeDirs: config.excludeDirs,
      allowedExtensions: allowedExtensions
    });

    this.lizardDetector = new LizardDetector();

    this.duplicationDetector = new DuplicationDetector({
      // 与华为云 cmetrics 官方定义对齐："连续超过 10 行代码块在其他地方重复记为一次重复"
      // - minLines=10：连续代码块至少 10 行才算一次重复
      minLines: config.detectors?.duplication?.minLines || 10
    });

    this.uploader = new CoderepoUploader({
      coderepoUrl: config.uploader?.coderepoUrl,
      timeout: (config.uploader?.timeout || 30) * 1000,
      useOidc: config.uploader?.useOidc,
      apigAppKey: config.uploader?.apigAppKey,
      apigAppSecret: config.uploader?.apigAppSecret,
      obsAk: config.uploader?.obsAk,
      obsSk: config.uploader?.obsSk
    });
  }

  async scan(options: any = {}) {
    const startTime = new Date();
    const startTimeFormatted = formatDateTime(startTime);
    this.logger.info('Starting code metrics scan...');

    const sourceInput = options.sourceDir || this.config.sourceDir;
    const sources = Array.isArray(sourceInput) ? sourceInput : [sourceInput];
    const resolvedSources = sources.map((src: any) =>
      path.isAbsolute(src) ? src : path.resolve(this.workingDir, src)
    );

    let slocResult: any = {};
    let lizardResult = {};
    let duplicationResult = {};
    const status = 0;

    try {
      // 数据扫描视为一个整体：任一指标探测器失败（抛错）都直接终止整个插件执行，
      // 不再继续扫描后上报部分结果，也不吞掉失败原因
      // scc 是唯一文件集与代码量来源：关闭 sloc 后 lizard / duplication 没有同口径数据可用，
      // codeScale / 总代码重复率 / 总文件重复率等必填指标也必然缺失，直接给出明确错误
      if (this.config.detectors?.sloc?.enabled === false) {
        throw new Error(
          'sloc 探测器不可关闭：scc 是 lizard / duplication 文件集与代码量的唯一来源，' +
          '请移除 config.detectors.sloc.enabled=false（或设为 true）'
        );
      }
      this.logger.info('Running scc detector (code size)...');
      slocResult = await this.slocDetector.detect(resolvedSources);

      // 实际执行的探测器状态
      const lizardRan = this.config.detectors?.lizard?.enabled !== false;
      const duplicationRan = this.config.detectors?.duplication?.enabled !== false;

      if (lizardRan) {
        this.logger.info('Running lizard detector (function complexity)...');
        // 传入 slocResult：lizard 只分析 scc 文件集中的文件，函数代码行也由 scc 计数；
        // 同时传入 scc 统计的仓库规模，用于动态计算 lizard 超时
        lizardResult = await this.lizardDetector.detect(slocResult, {
          fileCount: Array.isArray(slocResult.fileDetails) ? slocResult.fileDetails.length : 0,
          codeLines: slocResult.codeScale
        });
      } else {
        // 未执行 lizard 时提供空结果（函数均值 null），保证指标契约完整且 detectionInfo 反映未执行
        lizardResult = this.lizardDetector.getEmptyResult();
      }

      if (duplicationRan) {
        this.logger.info('Running duplication detector (code duplication)...');
        // 传入 slocResult：既提供文件集与 codeScale（总重复率分母），也提供每个文件的 scc loc（文件重复率分母）
        duplicationResult = await this.duplicationDetector.detect(slocResult);
      } else {
        // 未执行 duplication 时复用探测器的空结果契约，避免字段漂移
        duplicationResult = this.duplicationDetector.getEmptyResult();
      }

      const mergedMetrics = MetricsCalculator.mergeResults(slocResult, lizardResult, duplicationResult);
      MetricsCalculator.validate(mergedMetrics);
      const formattedMetrics = MetricsCalculator.formatForReport(mergedMetrics);

      // 从格式化结果中分离 fileDetails 和总体指标
      const { fileDetails, ...overallMetrics } = formattedMetrics;

      const endTime = new Date();
      const endTimeFormatted = formatDateTime(endTime);
      const durationMs = endTime.getTime() - startTime.getTime();

      const result: ScanResult = {
        ...overallMetrics,
        fileDetails: fileDetails,
        detectionInfo: {
          startTime: startTimeFormatted,
          endTime: endTimeFormatted,
          durationMs: durationMs,
          sources: resolvedSources,
          tools: {
            sloc: true,
            lizard: lizardRan,
            duplication: duplicationRan
          }
        }
      };

      this.logger.info(`Scan completed in ${durationMs}ms`);

      // 诊断日志：输出扫描结果规模，用于定位大数据量下的序列化超限问题
      let snapshotTotal = 0;
      for (const fd of fileDetails || []) {
        if (fd.snapshotData) snapshotTotal += fd.snapshotData.length;
      }
      this.logger.info(
        `Result scale: fileDetails=${(fileDetails || []).length}, snapshotDataTotal=${snapshotTotal} bytes, occurrences=${(formattedMetrics.duplicationOccurrences || []).length}`
      );

      if (options.output || this.config.output) {
        const outputPath = path.isAbsolute(options.output || this.config.output)
          ? (options.output || this.config.output)
          : path.resolve(this.workingDir, options.output || this.config.output);
        // 本地输出文件剥离大数据字段（snapshotData 与 duplicationOccurrences 的明文 content），
        // 避免超大代码库的 metrics.json 序列化触发 V8 Invalid string length。
        // - snapshotData 仅详情页展示用，DB 上报另有一份
        // - occurrence 的明文 content 仅上报用（uploader 已 Base64 编码后分批上报），
        //   本地保留 groupId/filePath/起止行等元数据即可
        const compactResult = {
          ...result,
          fileDetails: (result.fileDetails || []).map((fd) => {
            const rest: any = { ...fd };
            delete rest.snapshotData;
            return rest;
          }),
          // 重复块出现位置：超长明文 content 裁剪为「头部 + 省略标记 + 尾部」，
          // 防止累计超 V8 单字符串上限（复用上报侧 clipOversizeContent，按行省略）
          duplicationOccurrences: (result.duplicationOccurrences || []).map((occ) => {
            const MAX_CONTENT_CHARS = 15 * 1024;
            if (typeof occ.content === 'string' && occ.content.length > MAX_CONTENT_CHARS) {
              return {
                ...occ,
                content: this.uploader.clipOversizeContent(occ.content, MAX_CONTENT_CHARS)
              };
            }
            return occ;
          })
        };
        FileUtils.writeJsonFile(outputPath, compactResult);
        // 只输出文件基名，不落 runner 绝对路径（Ref #60）
        this.logger.info(`Results saved to: ${path.basename(outputPath)}`);
        this.logger.info(`Local output size approx: ${JSON.stringify(compactResult).length} bytes`);
      }

      // skipUpload：ref 为 tag / commitId / 非法值时入口要求只扫描不上报（服务端按分支登记记录）
      if (!options.skipUpload && (options.upload || this.config.uploader?.enabled)) {
        const uploadResult = await this.uploader.upload(formattedMetrics, {
          gitUrl: options.gitUrl,
          branchName: options.branchName,
          pipelineRunId: options.pipelineRunId,
          commitId: options.commitId,
          runNumber: options.runNumber,
          pipelineName: options.pipelineName,
          startTime: startTimeFormatted,
          endTime: endTimeFormatted,
          status: status
        });

        if (uploadResult.success) {
          // report 接口已不返回 recordId，改为输出 OBS 全量文件地址便于追溯；
          // obsUrl 内嵌从 gitUrl 提取的 owner/repo（外部可控），过 sanitize 防换行注入（Ref #64）
          this.logger.info(`Successfully uploaded metrics, obsUrl: ${sanitize(uploadResult.obsUrl)}`);
          // detailLink/tip：平台跳转链接或提示（两者最多其一，均为空表示上报失败/链接构建异常），供入口输出
          result.uploadInfo = {
            success: true,
            obsUrl: uploadResult.obsUrl,
            detailLink: uploadResult.detailLink || '',
            tip: uploadResult.tip || ''
          };
        } else {
          // 上报失败视为整个插件执行失败：不允许"扫描完成但结果未入库"静默通过；
          // 服务端/底层错误文本统一经 summarizeError 脱敏与路径脱敏后再抛出
          throw new Error(`指标上报失败: ${summarizeError(uploadResult.error || '未知原因')}`);
        }
      }

      return result;

    } catch (error: any) {
      // error.message 可能来自被扫描仓（lizard 等子进程 stderr），必须脱敏后再落日志；
      // 绝对路径统一替换为基名，避免 runner 工作区路径进入日志与上报
      this.logger.error(`Scan failed: ${redactAbsolutePaths(sanitize(error.message))}`);
      if (error && error.stack) {
        // 输出堆栈头部，辅助定位是哪个 JSON.stringify / 哪个阶段抛错
        this.logger.error(
          `Stack head: ${redactAbsolutePaths(sanitize(String(error.stack).split('\n').slice(0, 12).join('\n')))}`
        );
      }

      // 失败时也上传报告，附带错误信息；skipUpload 时同样跳过
      if (!options.skipUpload && (options.upload || this.config.uploader?.enabled)) {
        const endTimeFormatted = formatDateTime(new Date());
        try {
          // 扫描整体失败（任一指标探测器失败）时上报失败记录（仅含错误原因），便于平台区分失败扫描
          const errorReport = await this.uploader.upload(
            {},
            {
              gitUrl: options.gitUrl,
              branchName: options.branchName,
              pipelineRunId: options.pipelineRunId,
              commitId: options.commitId,
              runNumber: options.runNumber,
              pipelineName: options.pipelineName,
              startTime: startTimeFormatted,
              endTime: endTimeFormatted,
              status: 1,
              errorMessage: summarizeError(error)
            }
          );
          // upload 对「序列化/写盘失败」走返回值而非 throw，这里必须消费返回值，
          // 否则错误上报失败会静默丢失（可观测性回归）
          if (errorReport && errorReport.success === false && errorReport.error) {
            this.logger.error(`Failed to upload error report: ${redactAbsolutePaths(sanitize(errorReport.error))}`);
          }
        } catch (uploadError: any) {
          this.logger.error(`Failed to upload error report: ${redactAbsolutePaths(sanitize(uploadError.message))}`);
        }
      }

      throw error;
    }
  }
}

module.exports = {
  MetricsScanner,
  ConfigLoader,
  SlocDetector,
  LizardDetector,
  DuplicationDetector,
  MetricsCalculator
};
