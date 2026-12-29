const SlocDetector = require('./detectors/SlocDetector');
const LizardDetector = require('./detectors/LizardDetector');
const DuplicationDetector = require('./detectors/DuplicationDetector');
// 纯逻辑层模块以 ES import 引入，获得跨模块类型契约（strict 下不再退化为 any）
import { MetricsCalculator } from './calculators/MetricsCalculator';
// 纯类型导入：仅编译期使用，tsc / ncc 产物中都会被完全擦除
import type { ReportMetrics } from './calculators/MetricsCalculator';
import {
  DetectorName,
  DetectorRunState,
  DetectorStatuses,
  normalizeDetectorStatuses
} from './detectors/detectorStatus';
import { ERROR_MESSAGE_MAX_LENGTH, truncateText } from './utils/errorSummary';
const CoderepoUploader = require('./uploaders/CoderepoUploader');
const ConfigLoader = require('./config/loader');
const Logger = require('./utils/logger');
const FileUtils = require('./utils/fileUtils');
import { FileCollector } from './utils/fileCollector';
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

/** 失败探测器的错误原因摘要（探测器名 → 原因），供入口层写注解；没有失败探测器时为空对象 */
type DetectorErrors = Partial<Record<DetectorName, string>>;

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
  detectorErrors: DetectorErrors;
  uploadInfo?: ScanUploadInfo;
}

// 部分失败的失败原因汇总为上报 errorMessage："lizard: <原因>"（多个探测器以 "; " 分隔），截断到 500 字符以内
function buildDetectorErrorMessage(detectorErrors: DetectorErrors): string {
  const entries = Object.keys(detectorErrors).map((name) => `${name}: ${detectorErrors[name as DetectorName]}`);
  return truncateText(entries.join('; '), ERROR_MESSAGE_MAX_LENGTH);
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

    this.lizardDetector = new LizardDetector({
      excludeDirs: config.excludeDirs,
      allowedExtensions: allowedExtensions,
      lizardPath: config.detectors?.lizard?.path || 'lizard',
      workingDir: this.workingDir
    });

    this.duplicationDetector = new DuplicationDetector({
      excludeDirs: config.excludeDirs,
      allowedExtensions: allowedExtensions,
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

    const previewFiles = FileCollector.collectFiles(
      resolvedSources,
      this.config.excludeDirs || [],
      this.config.allowedExtensions || []
    );
    let slocResult = {};
    let lizardResult = {};
    let duplicationResult = {};
    const status = 0;
    // 本次执行中三个探测器的运行状态（未启用的保持 not_applicable）与失败原因
    const detectorStatuses = normalizeDetectorStatuses({});
    const detectorErrors: DetectorErrors = {};
    // 记录探测器结果上的运行状态：没有 status 字段的探测器结果视为 ok；failed 时保留原因摘要
    const recordDetectorResult = (name: DetectorName, result: DetectorRunState | null | undefined) => {
      detectorStatuses[name] = result?.status || 'ok';
      if (detectorStatuses[name] === 'failed') {
        detectorErrors[name] = result?.error || 'detector failed without error message';
      }
    };
    // 运行一个探测器：抛错时标记为 failed 后原样抛出（sloc / duplication 失败整次扫描失败，保持现状）
    const runDetector = async (name: DetectorName, detect: () => Promise<any>) => {
      try {
        const result = await detect();
        recordDetectorResult(name, result);
        return result;
      } catch (error) {
        detectorStatuses[name] = 'failed';
        throw error;
      }
    };

    try {
      if (this.config.detectors?.sloc?.enabled !== false) {
        this.logger.info('Running scc detector (code size)...');
        slocResult = await runDetector('sloc', () => this.slocDetector.detect(resolvedSources));
      }

      if (this.config.detectors?.lizard?.enabled !== false) {
        const installError = typeof options.lizardInstallError === 'string' ? options.lizardInstallError.trim() : '';
        if (installError) {
          // lizard 安装失败：不再运行 lizard（必然报 No module named lizard），直接按 failed 记录，
          // 原因取安装阶段给出的失败摘要；函数级指标随之为 null 而不是 0
          this.logger.error(`Skipping lizard detector: ${sanitize(installError)}`);
          lizardResult = this.lizardDetector.getFailedResult(installError);
          recordDetectorResult('lizard', lizardResult);
        } else {
          this.logger.info('Running lizard detector (function complexity)...');
          lizardResult = await runDetector('lizard', () => this.lizardDetector.detect(resolvedSources));
        }
      }

      if (this.config.detectors?.duplication?.enabled !== false) {
        this.logger.info('Running duplication detector (code duplication)...');
        // 传入 slocResult：既提供 codeScale（总重复率分母），也提供每个文件的 scc loc（文件重复率分母）
        duplicationResult = await runDetector('duplication', () =>
          this.duplicationDetector.detect(resolvedSources, slocResult)
        );
      }

      const mergedMetrics = MetricsCalculator.mergeResults(slocResult, lizardResult, duplicationResult);
      mergedMetrics.detectorStatuses = { ...detectorStatuses } as DetectorStatuses;
      MetricsCalculator.validate(mergedMetrics);
      const formattedMetrics = MetricsCalculator.formatForReport(mergedMetrics);

      // 部分失败的失败原因（当前只有 lizard 失败不阻断扫描），随上报记录写入 errorMessage
      const partialErrorMessage = buildDetectorErrorMessage(detectorErrors);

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
            sloc: this.config.detectors?.sloc?.enabled !== false,
            lizard: this.config.detectors?.lizard?.enabled !== false,
            duplication: this.config.detectors?.duplication?.enabled !== false
          }
        },
        detectorErrors: detectorErrors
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
            const { snapshotData, ...rest } = fd;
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
          status: status,
          // 部分失败（lizard failed）时 status 仍为 0，失败原因写入 errorMessage
          errorMessage: partialErrorMessage || undefined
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
          this.logger.error(`Failed to upload metrics: ${sanitize(uploadResult.error)}`);
          result.uploadInfo = { success: false, error: uploadResult.error };
        }
      }

      return result;

    } catch (error: any) {
      // error.message 可能来自被扫描仓（lizard 等子进程 stderr），必须脱敏后再落日志；
      // 下面的 Stack head 刻意保留多行，不套 sanitize（否则换行会被折叠成单行）
      this.logger.error(`Scan failed: ${sanitize(error.message)}`);
      if (error && error.stack) {
        // 输出堆栈头部，辅助定位是哪个 JSON.stringify / 哪个阶段抛错
        this.logger.error(`Stack head: ${error.stack.split('\n').slice(0, 12).join('\n')}`);
      }

      // 失败时也上传报告，附带错误信息；skipUpload 时同样跳过
      if (!options.skipUpload && (options.upload || this.config.uploader?.enabled)) {
        const endTimeFormatted = formatDateTime(new Date());
        try {
          // 失败记录带上各探测器的最终状态（失败的探测器为 failed），便于平台区分是哪一步失败
          const errorReport = await this.uploader.upload(
            { detectorStatuses: { ...detectorStatuses } },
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
              errorMessage: error.message
            }
          );
          // upload 对「序列化/写盘失败」走返回值而非 throw，这里必须消费返回值，
          // 否则错误上报失败会静默丢失（可观测性回归）
          if (errorReport && errorReport.success === false && errorReport.error) {
            this.logger.error(`Failed to upload error report: ${sanitize(errorReport.error)}`);
          }
        } catch (uploadError: any) {
          this.logger.error(`Failed to upload error report: ${sanitize(uploadError.message)}`);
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
