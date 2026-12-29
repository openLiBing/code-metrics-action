/**
 * 探测器运行状态模型（sloc / lizard / duplication 共用）。
 *
 * - ok：探测器正常运行，指标可用
 * - not_applicable：探测器未启用，或仓内没有可分析对象（如没有函数），均值类指标为 null
 * - failed：探测器运行失败（依赖安装失败、执行报错、输出不可解析），对应指标为 null 而不是 0
 *
 * 状态随上报数据顶层字段 detectorStatuses 一并上报，供后端区分"无函数"与"探测失败"。
 */

export type DetectorName = 'sloc' | 'lizard' | 'duplication';
export type DetectorStatusValue = 'ok' | 'not_applicable' | 'failed';

/** 上报数据 detectorStatuses 字段的形态：三个键固定存在 */
export interface DetectorStatuses {
  sloc: DetectorStatusValue;
  lizard: DetectorStatusValue;
  duplication: DetectorStatusValue;
}

/** 探测器结果上的运行状态字段（失败时附带原因） */
export interface DetectorRunState {
  status?: DetectorStatusValue;
  error?: string;
}

export const DETECTOR_NAMES: DetectorName[] = ['sloc', 'lizard', 'duplication'];
export const DETECTOR_STATUS_VALUES: DetectorStatusValue[] = ['ok', 'not_applicable', 'failed'];

export function isDetectorStatus(value: unknown): value is DetectorStatusValue {
  return typeof value === 'string' && (DETECTOR_STATUS_VALUES as string[]).includes(value);
}

/** 归一化为三键齐全的状态：缺省或非法的键按 not_applicable 处理（探测器未执行） */
export function normalizeDetectorStatuses(
  value?: Partial<Record<DetectorName, unknown>> | null
): DetectorStatuses {
  const statuses = {
    sloc: 'not_applicable',
    lizard: 'not_applicable',
    duplication: 'not_applicable'
  } as DetectorStatuses;
  for (const name of DETECTOR_NAMES) {
    const raw = value ? value[name] : undefined;
    if (isDetectorStatus(raw)) {
      statuses[name] = raw;
    }
  }
  return statuses;
}

/** 失败探测器名称列表（按 sloc / lizard / duplication 固定顺序） */
export function failedDetectorNames(statuses?: Partial<DetectorStatuses> | null): DetectorName[] {
  return DETECTOR_NAMES.filter((name) => statuses?.[name] === 'failed');
}
